// SPDX-License-Identifier: GPL-3.0-or-later
// Lightweight Windows 10/11 WASAPI Process Loopback audio helper for Vencord P2PStream.
// Captures either a specific window's process tree (--hwnd / --include-pid) or full system
// audio excluding a process tree such as Discord (--exclude-pid), emitting continuous
// real-time 48 kHz 16-bit stereo signed PCM (s16le) frames to stdout.

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <propidl.h>
#include <timeapi.h>
#include <wrl/implements.h>

#ifdef _MSC_VER
#pragma comment(lib, "winmm.lib")
#endif
#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <cwctype>
#include <iterator>
#include <vector>

#if defined(__has_include)
#if __has_include(<audioclientactivationparams.h>)
#include <audioclientactivationparams.h>
#define P2P_HAVE_ACTIVATION_PARAMS_HEADER 1
#endif
#endif

#ifndef P2P_HAVE_ACTIVATION_PARAMS_HEADER
#ifndef VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
#define VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK L"VAD\\Process_Loopback"
#endif

typedef enum PROCESS_LOOPBACK_MODE {
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1,
} PROCESS_LOOPBACK_MODE;

typedef struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
    DWORD TargetProcessId;
    PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
} AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS;

typedef enum AUDIOCLIENT_ACTIVATION_TYPE {
    AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT = 0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1,
} AUDIOCLIENT_ACTIVATION_TYPE;

typedef struct AUDIOCLIENT_ACTIVATION_PARAMS {
    AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
    union {
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    };
} AUDIOCLIENT_ACTIVATION_PARAMS;
#endif

namespace {

constexpr const char* kHelperVersion = "p2p-audio-capture 1.0.0";
constexpr uint32_t kSampleRate = 48000;
constexpr uint16_t kChannels = 2;
constexpr uint16_t kBitsPerSample = 16;
constexpr uint32_t kBytesPerFrame = (kChannels * kBitsPerSample) / 8; // 4 bytes
constexpr uint32_t kSilenceChunkFrames = 480;                        // 10 ms

std::atomic<bool> g_stopRequested{false};
std::atomic<HANDLE> g_stopEvent{nullptr};

using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::FtmBase;
using Microsoft::WRL::Make;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;

class ProcessLoopbackCompletionHandler final
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
public:
    HRESULT RuntimeClassInitialize() {
        doneEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        return doneEvent_ ? S_OK : HRESULT_FROM_WIN32(GetLastError());
    }

    ~ProcessLoopbackCompletionHandler() override {
        if (doneEvent_) {
            CloseHandle(doneEvent_);
            doneEvent_ = nullptr;
        }
    }

    void Cancel() {
        canceled_.store(true, std::memory_order_release);
    }

    HANDLE GetEventHandle() const {
        return doneEvent_;
    }

    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
        if (canceled_.load(std::memory_order_acquire)) {
            return S_OK;
        }
        HRESULT opHr = E_FAIL;
        ComPtr<IUnknown> unk;
        HRESULT hr = operation ? operation->GetActivateResult(&opHr, &unk) : E_INVALIDARG;
        if (SUCCEEDED(hr)) {
            hr = opHr;
        }
        if (SUCCEEDED(hr) && unk) {
            hr = unk.As(&audioClient_);
        }
        activateHr_ = hr;
        if (doneEvent_ && !canceled_.load(std::memory_order_acquire)) {
            SetEvent(doneEvent_);
        }
        return S_OK;
    }

    HRESULT GetResult(IAudioClient** outClient) const {
        if (!outClient) return E_POINTER;
        *outClient = audioClient_.Get();
        if (*outClient) {
            (*outClient)->AddRef();
        }
        return activateHr_;
    }

private:
    HANDLE doneEvent_{nullptr};
    std::atomic<bool> canceled_{false};
    HRESULT activateHr_{E_FAIL};
    ComPtr<IAudioClient> audioClient_;
};

struct ChildPidSearch {
    DWORD hostPid;
    DWORD childPid;
};

BOOL CALLBACK FindCoreWindowPidProc(HWND childHwnd, LPARAM lParam) {
    auto* search = reinterpret_cast<ChildPidSearch*>(lParam);
    DWORD pid = 0;
    GetWindowThreadProcessId(childHwnd, &pid);
    if (pid == 0 || pid == search->hostPid) {
        return TRUE;
    }
    wchar_t className[128]{};
    if (GetClassNameW(childHwnd, className, static_cast<int>(std::size(className))) > 0 &&
        wcscmp(className, L"Windows.UI.Core.CoreWindow") == 0) {
        search->childPid = pid;
        return FALSE;
    }
    return TRUE;
}

bool IsApplicationFrameHostPid(DWORD pid) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return false;
    wchar_t imagePath[MAX_PATH]{};
    DWORD len = static_cast<DWORD>(std::size(imagePath));
    bool match = false;
    if (QueryFullProcessImageNameW(proc, 0, imagePath, &len)) {
        const wchar_t* base = wcsrchr(imagePath, L'\\');
        const wchar_t* fileName = base ? base + 1 : imagePath;
        match = (_wcsicmp(fileName, L"ApplicationFrameHost.exe") == 0);
    }
    CloseHandle(proc);
    return match;
}

bool ResolvePidFromHwnd(const wchar_t* hexArg, DWORD* outPid) {
    if (!hexArg || !outPid) return false;
    if (wcsncmp(hexArg, L"0x", 2) != 0 && wcsncmp(hexArg, L"0X", 2) != 0) {
        return false;
    }
    if (!std::iswxdigit(hexArg[2])) {
        return false;
    }
    errno = 0;
    wchar_t* endPtr = nullptr;
    unsigned long long rawVal = wcstoull(hexArg, &endPtr, 16);
    if (errno == ERANGE || endPtr == hexArg || *endPtr != L'\0' || rawVal == 0) {
        return false;
    }
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(rawVal));
    if (!IsWindow(hwnd)) {
        return false;
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) {
        return false;
    }
    if (IsApplicationFrameHostPid(pid)) {
        ChildPidSearch search{pid, 0};
        EnumChildWindows(hwnd, FindCoreWindowPidProc, reinterpret_cast<LPARAM>(&search));
        if (search.childPid != 0) {
            pid = search.childPid;
        }
    }
    *outPid = pid;
    return true;
}

bool ParseUint32Arg(const wchar_t* arg, DWORD* outVal) {
    if (!arg || !std::iswdigit(arg[0]) || !outVal) return false;
    errno = 0;
    wchar_t* endPtr = nullptr;
    unsigned long val = wcstoul(arg, &endPtr, 10);
    if (errno == ERANGE || endPtr == arg || *endPtr != L'\0' || val == 0 || val > 0xFFFFFFFFUL) {
        return false;
    }
    *outVal = static_cast<DWORD>(val);
    return true;
}

DWORD WINAPI StdinWatchThread(LPVOID) {
    HANDLE hStdin = GetStdHandle(STD_INPUT_HANDLE);
    if (hStdin && hStdin != INVALID_HANDLE_VALUE) {
        char buf[64];
        DWORD readBytes = 0;
        while (ReadFile(hStdin, buf, sizeof(buf), &readBytes, nullptr) && readBytes > 0) {
            // Drain parent keepalive input until EOF.
        }
    }
    g_stopRequested.store(true, std::memory_order_release);
    if (HANDLE ev = g_stopEvent.load(std::memory_order_acquire)) {
        SetEvent(ev);
    }
    return 0;
}

bool WriteAllStdout(HANDLE hStdout, const void* data, size_t bytes) {
    const auto* ptr = static_cast<const uint8_t*>(data);
    size_t remaining = bytes;
    while (remaining > 0) {
        const DWORD chunk = static_cast<DWORD>(std::min<size_t>(remaining, 65536));
        DWORD written = 0;
        if (!WriteFile(hStdout, ptr, chunk, &written, nullptr) || written == 0) {
            return false;
        }
        ptr += written;
        remaining -= written;
    }
    return true;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && wcscmp(argv[1], L"--version") == 0) {
        std::printf("%s\n", kHelperVersion);
        return 0;
    }

    if (argc != 3) {
        std::fprintf(stderr, "Usage: p2p-audio-capture (--hwnd 0x... | --include-pid <pid> | --exclude-pid <pid> | --version)\n");
        return 2;
    }

    DWORD targetPid = 0;
    PROCESS_LOOPBACK_MODE loopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;

    if (wcscmp(argv[1], L"--hwnd") == 0) {
        if (!ResolvePidFromHwnd(argv[2], &targetPid)) {
            std::fprintf(stderr, "Invalid or closed window handle.\n");
            return 2;
        }
        loopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    } else if (wcscmp(argv[1], L"--include-pid") == 0) {
        if (!ParseUint32Arg(argv[2], &targetPid)) {
            std::fprintf(stderr, "Invalid include PID.\n");
            return 2;
        }
        loopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    } else if (wcscmp(argv[1], L"--exclude-pid") == 0) {
        if (!ParseUint32Arg(argv[2], &targetPid)) {
            std::fprintf(stderr, "Invalid exclude PID.\n");
            return 2;
        }
        loopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
    } else {
        std::fprintf(stderr, "Unknown argument.\n");
        return 2;
    }

    _setmode(_fileno(stdout), _O_BINARY);
    std::setvbuf(stdout, nullptr, _IONBF, 0);

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "CoInitializeEx failed (0x%08lX).\n", static_cast<unsigned long>(hr));
        return 1;
    }

    HANDLE hSampleEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    HANDLE stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_stopEvent.store(stopEvent, std::memory_order_release);
    if (!hSampleEvent || !stopEvent) {
        std::fprintf(stderr, "Failed creating Win32 synchronization events.\n");
        if (hSampleEvent) CloseHandle(hSampleEvent);
        if (stopEvent) {
            g_stopEvent.store(nullptr, std::memory_order_release);
            CloseHandle(stopEvent);
        }
        CoUninitialize();
        return 1;
    }

    HANDLE hStdinThread = CreateThread(nullptr, 0, StdinWatchThread, nullptr, 0, nullptr);

    AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = targetPid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = loopbackMode;

    PROPVARIANT activateProp{};
    activateProp.vt = VT_BLOB;
    activateProp.blob.cbSize = sizeof(params);
    activateProp.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

    ComPtr<ProcessLoopbackCompletionHandler> completionHandler = Make<ProcessLoopbackCompletionHandler>();
    hr = completionHandler ? completionHandler->RuntimeClassInitialize() : E_OUTOFMEMORY;
    IActivateAudioInterfaceAsyncOperation* asyncOp = nullptr;
    IAudioClient* audioClient = nullptr;
    IAudioCaptureClient* captureClient = nullptr;
    bool clientStarted = false;
    int exitCode = 0;

    do {
        if (FAILED(hr)) {
            std::fprintf(stderr, "Failed creating WASAPI completion handler (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }
        hr = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            __uuidof(IAudioClient),
            &activateProp,
            completionHandler.Get(),
            &asyncOp);
        if (FAILED(hr)) {
            std::fprintf(stderr, "ActivateAudioInterfaceAsync failed (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }

        HANDLE activateHandles[2] = {stopEvent, completionHandler->GetEventHandle()};
        const DWORD waitRes = WaitForMultipleObjects(2, activateHandles, FALSE, 5000);
        if (waitRes == WAIT_OBJECT_0) {
            break;
        }
        if (waitRes != WAIT_OBJECT_0 + 1) {
            std::fprintf(stderr, "Timed out waiting for WASAPI process loopback activation.\n");
            exitCode = 1;
            break;
        }

        hr = completionHandler->GetResult(&audioClient);
        if (FAILED(hr) || !audioClient) {
            std::fprintf(stderr, "WASAPI process loopback requires Windows 10 21H2+ / Windows 11 (0x%08lX).\n",
                         static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }

        WAVEFORMATEX wfx{};
        wfx.wFormatTag = WAVE_FORMAT_PCM;
        wfx.nChannels = kChannels;
        wfx.nSamplesPerSec = kSampleRate;
        wfx.wBitsPerSample = kBitsPerSample;
        wfx.nBlockAlign = (kChannels * kBitsPerSample) / 8;
        wfx.nAvgBytesPerSec = kSampleRate * wfx.nBlockAlign;
        wfx.cbSize = 0;

        constexpr DWORD kStreamFlags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, kStreamFlags, 200000 /* 20 ms */, 0, &wfx, nullptr);
        if (FAILED(hr)) {
            std::fprintf(stderr, "IAudioClient::Initialize failed (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }

        hr = audioClient->SetEventHandle(hSampleEvent);
        if (FAILED(hr)) {
            std::fprintf(stderr, "IAudioClient::SetEventHandle failed (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }

        hr = audioClient->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&captureClient));
        if (FAILED(hr) || !captureClient) {
            std::fprintf(stderr, "GetService(IAudioCaptureClient) failed (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }

        hr = audioClient->Start();
        if (FAILED(hr)) {
            std::fprintf(stderr, "IAudioClient::Start failed (0x%08lX).\n", static_cast<unsigned long>(hr));
            exitCode = 1;
            break;
        }
        clientStarted = true;

        HANDLE hStdout = GetStdHandle(STD_OUTPUT_HANDLE);
        if (!hStdout || hStdout == INVALID_HANDLE_VALUE) {
            exitCode = 1;
            break;
        }

        std::vector<uint8_t> silenceBuf(static_cast<size_t>(kSilenceChunkFrames) * kBytesPerFrame, 0);
        const bool timerBoosted = (timeBeginPeriod(1) == TIMERR_NOERROR);
        LARGE_INTEGER qpcFreq{};
        LARGE_INTEGER qpcStart{};
        QueryPerformanceFrequency(&qpcFreq);
        QueryPerformanceCounter(&qpcStart);
        uint64_t totalFramesWritten = 0;
        bool pipeBroken = false;

        HANDLE waitHandles[2] = {stopEvent, hSampleEvent};
        bool deviceFatal = false;
        while (!g_stopRequested.load(std::memory_order_acquire) && !pipeBroken && !deviceFatal) {
            const DWORD signaled = WaitForMultipleObjects(2, waitHandles, FALSE, 10);
            if (signaled == WAIT_OBJECT_0) {
                break;
            }

            UINT32 packetFrames = 0;
            for (;;) {
                const HRESULT nextHr = captureClient->GetNextPacketSize(&packetFrames);
                if (FAILED(nextHr)) {
                    if (nextHr == AUDCLNT_E_DEVICE_INVALIDATED || nextHr == AUDCLNT_E_SERVICE_NOT_RUNNING) {
                        std::fprintf(stderr, "WASAPI audio endpoint invalidated or stopped (0x%08lX).\n",
                                     static_cast<unsigned long>(nextHr));
                        deviceFatal = true;
                        exitCode = 1;
                    }
                    break;
                }
                if (packetFrames == 0) {
                    break;
                }
                BYTE* data = nullptr;
                UINT32 numFrames = 0;
                DWORD flags = 0;
                hr = captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
                if (FAILED(hr)) {
                    if (hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == AUDCLNT_E_SERVICE_NOT_RUNNING) {
                        deviceFatal = true;
                        exitCode = 1;
                    }
                    break;
                }

                if (numFrames > 0) {
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == nullptr) {
                        uint32_t left = numFrames;
                        while (left > 0) {
                            const uint32_t batch = std::min(left, kSilenceChunkFrames);
                            if (!WriteAllStdout(hStdout, silenceBuf.data(), static_cast<size_t>(batch) * kBytesPerFrame)) {
                                pipeBroken = true;
                                break;
                            }
                            left -= batch;
                        }
                    } else {
                        if (!WriteAllStdout(hStdout, data, static_cast<size_t>(numFrames) * kBytesPerFrame)) {
                            pipeBroken = true;
                        }
                    }
                    totalFramesWritten += numFrames;
                }

                captureClient->ReleaseBuffer(numFrames);
                if (pipeBroken) {
                    break;
                }
            }

            if (pipeBroken || deviceFatal) {
                break;
            }

            // Pace continuous real-time silence only once behind by >= 60 ms, keeping a 20 ms headroom
            // so normal WASAPI callback jitter under heavy game load never gets preempted by silence.
            LARGE_INTEGER qpcNow{};
            QueryPerformanceCounter(&qpcNow);
            const uint64_t elapsedTicks = static_cast<uint64_t>(qpcNow.QuadPart - qpcStart.QuadPart);
            const uint64_t expectedFrames = (elapsedTicks * kSampleRate) / static_cast<uint64_t>(qpcFreq.QuadPart);
            constexpr uint64_t kSilenceTriggerLagFrames = kSilenceChunkFrames * 6;  // 60 ms
            constexpr uint64_t kSilenceHeadroomFrames = kSilenceChunkFrames * 2;    // 20 ms

            if (expectedFrames > totalFramesWritten + kSilenceTriggerLagFrames) {
                uint64_t deficit = expectedFrames - totalFramesWritten - kSilenceHeadroomFrames;
                if (deficit > kSampleRate / 5) { // Cap catch-up burst to 200 ms and re-anchor clock
                    qpcStart.QuadPart = qpcNow.QuadPart -
                                        static_cast<LONGLONG>((totalFramesWritten * static_cast<uint64_t>(qpcFreq.QuadPart)) /
                                                              kSampleRate);
                    deficit = kSilenceChunkFrames;
                }
                while (deficit > 0) {
                    const uint32_t batch = static_cast<uint32_t>(std::min<uint64_t>(deficit, kSilenceChunkFrames));
                    if (!WriteAllStdout(hStdout, silenceBuf.data(), static_cast<size_t>(batch) * kBytesPerFrame)) {
                        pipeBroken = true;
                        break;
                    }
                    totalFramesWritten += batch;
                    deficit -= batch;
                }
            } else if (totalFramesWritten > expectedFrames + (kSampleRate / 10)) {
                qpcStart.QuadPart = qpcNow.QuadPart -
                                    static_cast<LONGLONG>((totalFramesWritten * static_cast<uint64_t>(qpcFreq.QuadPart)) /
                                                          kSampleRate);
            }
        }
        if (timerBoosted) {
            timeEndPeriod(1);
        }
    } while (false);

    if (completionHandler) {
        completionHandler->Cancel();
    }
    if (clientStarted && audioClient) {
        audioClient->Stop();
    }
    if (captureClient) {
        captureClient->Release();
    }
    if (audioClient) {
        audioClient->Release();
    }
    if (asyncOp) {
        asyncOp->Release();
    }
    completionHandler.Reset();

    g_stopRequested.store(true, std::memory_order_release);
    SetEvent(stopEvent);
    if (hStdinThread) {
        CancelSynchronousIo(hStdinThread);
        WaitForSingleObject(hStdinThread, 1000);
        CloseHandle(hStdinThread);
    }

    CloseHandle(hSampleEvent);
    HANDLE prevStop = g_stopEvent.exchange(nullptr, std::memory_order_acq_rel);
    if (prevStop) {
        CloseHandle(prevStop);
    }
    CoUninitialize();
    return exitCode;
}
