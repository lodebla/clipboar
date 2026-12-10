// Win32 primitives for the Windows round-trip check (tests/windows/app-roundtrip). Compiled by
// win32-agent.ps1 with Add-Type; every input goes through SendInput, as a user's keyboard and mouse.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ClipboarWin4
{
    public sealed class WindowInfo
    {
        public string Hwnd = "";
        public int Pid;
        public string ClassName = "";
        public string Title = "";
        public bool Visible;
        public bool Iconic;
        public int Left, Top, Width, Height;
        public string ExStyle = "";
        public string Owner = "";
    }

    public sealed class ActivationResult
    {
        public bool Ok;
        public string Method = "";
        public List<string> Attempts = new List<string>();
        public string ForegroundBefore = "";
        public string ForegroundAfter = "";
    }

    public static class Native
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Sequential)]
        struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Explicit)]
        struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

        [StructLayout(LayoutKind.Sequential)]
        struct INPUT { public uint type; public InputUnion u; }

        [StructLayout(LayoutKind.Sequential)]
        struct NOTIFYICONIDENTIFIER { public uint cbSize; public IntPtr hWnd; public uint uID; public Guid guidItem; }

        delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

        const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4;
        const uint MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4, MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10;
        const uint WM_GETTEXT = 0x000D, WM_GETTEXTLENGTH = 0x000E, WM_SETTEXT = 0x000C, WM_CLOSE = 0x0010;
        const uint MN_GETHMENU = 0x01E1;
        const uint SMTO_ABORTIFHUNG = 0x2;
        const uint CF_UNICODETEXT = 13;
        const int GWL_EXSTYLE = -20;
        const uint GW_OWNER = 4;
        const uint MF_BYPOSITION = 0x400;

        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool doAttach);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, StringBuilder lParam, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr owner);
        [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
        [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint format);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClipboardFormatName(uint format, StringBuilder name, int max);
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
        [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER identifier, out RECT rect);
        [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuString(IntPtr menu, uint item, StringBuilder text, int max, uint flags);
        [DllImport("user32.dll")] static extern bool GetMenuItemRect(IntPtr hwnd, IntPtr menu, uint item, out RECT rect);
        [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, int length, out int needed);
        [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr process);
        [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr process);

        static string Hex(IntPtr value) { return "0x" + value.ToInt64().ToString("X"); }
        public static IntPtr Parse(string hwnd)
        {
            string value = hwnd.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? hwnd.Substring(2) : hwnd;
            return new IntPtr(long.Parse(value, System.Globalization.NumberStyles.HexNumber));
        }

        /// Stops every thread of the process, as a busy app whose UI thread cannot take its
        /// activation yet, and resumes it from a background thread after `ms` whatever the caller does.
        public static int SuspendFor(int pid, int ms)
        {
            int status = WithProcess(pid, NtSuspendProcess);
            if (status != 0) throw new InvalidOperationException("NtSuspendProcess(" + pid + ") = 0x" + status.ToString("X8"));
            // A process that has exited meanwhile has nothing to resume.
            var resume = new Thread(() => { Thread.Sleep(ms); try { Resume(pid); } catch (Win32Exception) { } });
            resume.IsBackground = true;
            resume.Start();
            return ms;
        }

        /// Resumes a process stopped by SuspendFor; a process that runs already is left as it is.
        public static int Resume(int pid) { return WithProcess(pid, NtResumeProcess); }

        static int WithProcess(int pid, Func<IntPtr, int> action)
        {
            const uint PROCESS_SUSPEND_RESUME = 0x0800;
            IntPtr process = OpenProcess(PROCESS_SUSPEND_RESUME, false, pid);
            if (process == IntPtr.Zero) throw new Win32Exception();
            try { return action(process); } finally { CloseHandle(process); }
        }

        public static WindowInfo Describe(IntPtr hwnd)
        {
            var info = new WindowInfo();
            info.Hwnd = Hex(hwnd);
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return info;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            info.Pid = (int)pid;
            var text = new StringBuilder(512);
            GetClassName(hwnd, text, text.Capacity);
            info.ClassName = text.ToString();
            text.Clear();
            GetWindowText(hwnd, text, text.Capacity);
            info.Title = text.ToString();
            info.Visible = IsWindowVisible(hwnd);
            info.Iconic = IsIconic(hwnd);
            RECT rect;
            if (GetWindowRect(hwnd, out rect))
            {
                info.Left = rect.Left; info.Top = rect.Top;
                info.Width = rect.Right - rect.Left; info.Height = rect.Bottom - rect.Top;
            }
            info.ExStyle = "0x" + GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64().ToString("X");
            IntPtr owner = GetWindow(hwnd, GW_OWNER);
            info.Owner = owner == IntPtr.Zero ? "" : Hex(owner);
            return info;
        }

        public static WindowInfo Foreground() { return Describe(GetForegroundWindow()); }

        /// <summary>Top-level windows; pid 0 lists the visible windows of every process.</summary>
        public static List<WindowInfo> TopLevel(int pid)
        {
            var found = new List<WindowInfo>();
            EnumWindows((hwnd, _) =>
            {
                uint owner;
                GetWindowThreadProcessId(hwnd, out owner);
                if (pid == 0 ? IsWindowVisible(hwnd) : owner == (uint)pid) found.Add(Describe(hwnd));
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static List<WindowInfo> Children(IntPtr parent)
        {
            var found = new List<WindowInfo>();
            EnumChildWindows(parent, (hwnd, _) => { found.Add(Describe(hwnd)); return true; }, IntPtr.Zero);
            return found;
        }

        /// <summary>The first descendant edit control (classic Edit or any RichEdit), or the window itself.</summary>
        public static IntPtr EditControl(IntPtr window)
        {
            IntPtr match = IntPtr.Zero;
            EnumChildWindows(window, (hwnd, _) =>
            {
                var name = new StringBuilder(256);
                GetClassName(hwnd, name, name.Capacity);
                string cls = name.ToString();
                if (cls == "Edit" || cls.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase))
                {
                    match = hwnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return match;
        }

        public static string GetText(IntPtr hwnd)
        {
            IntPtr length;
            if (SendMessageTimeout(hwnd, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 3000, out length) == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "WM_GETTEXTLENGTH failed");
            var buffer = new StringBuilder(length.ToInt32() + 2);
            IntPtr copied;
            if (SendMessageTimeout(hwnd, WM_GETTEXT, new IntPtr(buffer.Capacity), buffer, SMTO_ABORTIFHUNG, 3000, out copied) == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "WM_GETTEXT failed");
            return buffer.ToString();
        }

        public static bool SetText(IntPtr hwnd, string text)
        {
            IntPtr result;
            return SendMessageTimeout(hwnd, WM_SETTEXT, IntPtr.Zero, text, SMTO_ABORTIFHUNG, 3000, out result) != IntPtr.Zero;
        }

        public static bool Close(IntPtr hwnd) { return PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); }

        static bool WaitForeground(IntPtr hwnd)
        {
            for (int i = 0; i < 10; i++)
            {
                if (GetForegroundWindow() == hwnd) return true;
                Thread.Sleep(30);
            }
            return false;
        }

        /// <summary>
        /// Brings a window to the foreground, trying the documented routes in order and recording
        /// each: a process that is not the foreground one may be refused by the foreground lock.
        /// </summary>
        public static ActivationResult Activate(IntPtr hwnd)
        {
            var result = new ActivationResult();
            IntPtr before = GetForegroundWindow();
            result.ForegroundBefore = Hex(before);
            if (before == hwnd) { result.Ok = true; result.Method = "already-foreground"; result.ForegroundAfter = Hex(hwnd); return result; }
            if (IsIconic(hwnd)) ShowWindow(hwnd, 9);

            SetForegroundWindow(hwnd);
            result.Attempts.Add("SetForegroundWindow");
            if (WaitForeground(hwnd)) { result.Ok = true; result.Method = "SetForegroundWindow"; }

            if (!result.Ok)
            {
                IntPtr foreground = GetForegroundWindow();
                uint ignored;
                uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
                uint current = GetCurrentThreadId();
                bool attached = foregroundThread != 0 && foregroundThread != current && AttachThreadInput(current, foregroundThread, true);
                try
                {
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                }
                finally
                {
                    if (attached) AttachThreadInput(current, foregroundThread, false);
                }
                result.Attempts.Add("AttachThreadInput(attached=" + attached + ")");
                if (WaitForeground(hwnd)) { result.Ok = true; result.Method = "AttachThreadInput"; }
            }

            if (!result.Ok)
            {
                // A completed Alt tap lifts the foreground lock for the next SetForegroundWindow.
                SendKeys("alt");
                SetForegroundWindow(hwnd);
                result.Attempts.Add("alt-tap");
                if (WaitForeground(hwnd)) { result.Ok = true; result.Method = "alt-tap"; }
            }

            if (!result.Ok)
            {
                SwitchToThisWindow(hwnd, true);
                result.Attempts.Add("SwitchToThisWindow");
                if (WaitForeground(hwnd)) { result.Ok = true; result.Method = "SwitchToThisWindow"; }
            }
            result.ForegroundAfter = Hex(GetForegroundWindow());
            return result;
        }

        static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "ctrl", 0x11 }, { "control", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "win", 0x5B },
            { "enter", 0x0D }, { "escape", 0x1B }, { "esc", 0x1B }, { "tab", 0x09 }, { "space", 0x20 },
            { "backspace", 0x08 }, { "delete", 0x2E }, { "home", 0x24 }, { "end", 0x23 },
            { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
        };
        static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x2E, 0x24, 0x23, 0x25, 0x26, 0x27, 0x28, 0x5B };

        static ushort VirtualKey(string name)
        {
            ushort vk;
            if (Keys.TryGetValue(name, out vk)) return vk;
            if (name.Length == 1 && char.IsLetterOrDigit(name[0])) return (ushort)char.ToUpperInvariant(name[0]);
            if (name.Length >= 2 && (name[0] == 'f' || name[0] == 'F'))
            {
                int number;
                if (int.TryParse(name.Substring(1), out number) && number >= 1 && number <= 24) return (ushort)(0x6F + number);
            }
            throw new ArgumentException("Unknown key: " + name);
        }

        static INPUT Key(ushort vk, bool up)
        {
            var input = new INPUT { type = INPUT_KEYBOARD };
            input.u.ki.wVk = vk;
            input.u.ki.wScan = (ushort)MapVirtualKey(vk, 0);
            input.u.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (Extended.Contains(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
            return input;
        }

        static uint Send(List<INPUT> inputs)
        {
            uint sent = SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            if (sent != inputs.Count)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SendInput inserted " + sent + " of " + inputs.Count + " events");
            return sent;
        }

        /// <summary>Sends one chord such as "ctrl+shift+v" in a single SendInput call.</summary>
        public static uint SendKeys(string chord)
        {
            var keys = new List<ushort>();
            foreach (string part in chord.Split('+')) keys.Add(VirtualKey(part.Trim()));
            var inputs = new List<INPUT>();
            foreach (ushort vk in keys) inputs.Add(Key(vk, false));
            for (int i = keys.Count - 1; i >= 0; i--) inputs.Add(Key(keys[i], true));
            return Send(inputs);
        }

        /// <summary>Types text as Unicode keyboard input (KEYEVENTF_UNICODE), one UTF-16 unit per event.</summary>
        public static uint TypeText(string text)
        {
            var inputs = new List<INPUT>();
            foreach (char unit in text)
            {
                if (unit == '\n') { inputs.Add(Key(0x0D, false)); inputs.Add(Key(0x0D, true)); continue; }
                if (unit == '\r') continue;
                foreach (bool up in new[] { false, true })
                {
                    var input = new INPUT { type = INPUT_KEYBOARD };
                    input.u.ki.wScan = unit;
                    input.u.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
                    inputs.Add(input);
                }
            }
            return Send(inputs);
        }

        public static uint Click(int x, int y, string button)
        {
            if (!SetCursorPos(x, y)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetCursorPos failed");
            Thread.Sleep(80);
            bool right = string.Equals(button, "right", StringComparison.OrdinalIgnoreCase);
            var inputs = new List<INPUT>();
            foreach (uint flag in right ? new[] { MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP } : new[] { MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP })
            {
                var input = new INPUT { type = INPUT_MOUSE };
                input.u.mi.dwFlags = flag;
                inputs.Add(input);
            }
            return Send(inputs);
        }

        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

        /// <summary>Moves the pointer with one absolute SendInput move, as a mouse does (not SetCursorPos).</summary>
        public static uint MoveTo(int x, int y)
        {
            int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
            var input = new INPUT { type = INPUT_MOUSE };
            input.u.mi.dx = (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1));
            input.u.mi.dy = (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1));
            // MOUSEEVENTF_MOVE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_ABSOLUTE
            input.u.mi.dwFlags = 0x0001 | 0x4000 | 0x8000;
            return Send(new List<INPUT> { input });
        }

        /// <summary>Presses or releases one mouse button where the pointer is.</summary>
        public static uint Button(string button, bool up)
        {
            bool right = string.Equals(button, "right", StringComparison.OrdinalIgnoreCase);
            var input = new INPUT { type = INPUT_MOUSE };
            input.u.mi.dwFlags = right ? (up ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_RIGHTDOWN) : (up ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_LEFTDOWN);
            return Send(new List<INPUT> { input });
        }

        public static Dictionary<string, object> Clipboard()
        {
            var result = new Dictionary<string, object>();
            result["sequence"] = GetClipboardSequenceNumber();
            bool open = false;
            for (int i = 0; i < 20 && !open; i++)
            {
                open = OpenClipboard(IntPtr.Zero);
                if (!open) Thread.Sleep(50);
            }
            if (!open) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenClipboard failed");
            try
            {
                IntPtr owner = GetClipboardOwner();
                uint ownerPid = 0;
                if (owner != IntPtr.Zero) GetWindowThreadProcessId(owner, out ownerPid);
                result["ownerPid"] = ownerPid;
                var formats = new List<string>();
                uint format = 0;
                while ((format = EnumClipboardFormats(format)) != 0)
                {
                    var name = new StringBuilder(256);
                    formats.Add(GetClipboardFormatName(format, name, name.Capacity) > 0 ? format + ":" + name : format.ToString());
                }
                result["formats"] = formats;
                IntPtr data = GetClipboardData(CF_UNICODETEXT);
                if (data != IntPtr.Zero)
                {
                    IntPtr locked = GlobalLock(data);
                    try { result["text"] = Marshal.PtrToStringUni(locked); }
                    finally { GlobalUnlock(data); }
                }
            }
            finally { CloseClipboard(); }
            return result;
        }

        /// <summary>HRESULT and rectangle of Shell_NotifyIconGetRect for (hwnd, uID).</summary>
        public static Dictionary<string, object> NotifyIconRect(IntPtr hwnd, uint id)
        {
            var identifier = new NOTIFYICONIDENTIFIER { hWnd = hwnd, uID = id };
            identifier.cbSize = (uint)Marshal.SizeOf(typeof(NOTIFYICONIDENTIFIER));
            RECT rect;
            int hr = Shell_NotifyIconGetRect(ref identifier, out rect);
            var result = new Dictionary<string, object>();
            result["hresult"] = "0x" + hr.ToString("X8");
            result["ok"] = hr == 0;
            result["left"] = rect.Left; result["top"] = rect.Top; result["right"] = rect.Right; result["bottom"] = rect.Bottom;
            return result;
        }

        /// <summary>Items of an open popup menu window (class #32768) with their screen rectangles.</summary>
        public static List<Dictionary<string, object>> MenuItems(IntPtr menuWindow)
        {
            var items = new List<Dictionary<string, object>>();
            IntPtr menu;
            if (SendMessageTimeout(menuWindow, MN_GETHMENU, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 2000, out menu) == IntPtr.Zero || menu == IntPtr.Zero)
                return items;
            int count = GetMenuItemCount(menu);
            for (int i = 0; i < count; i++)
            {
                var text = new StringBuilder(256);
                GetMenuString(menu, (uint)i, text, text.Capacity, MF_BYPOSITION);
                RECT rect;
                bool hasRect = GetMenuItemRect(IntPtr.Zero, menu, (uint)i, out rect);
                var item = new Dictionary<string, object>();
                item["index"] = i;
                item["text"] = text.ToString();
                item["hasRect"] = hasRect;
                item["left"] = rect.Left; item["top"] = rect.Top; item["right"] = rect.Right; item["bottom"] = rect.Bottom;
                items.Add(item);
            }
            return items;
        }

        public static Dictionary<string, object> Session()
        {
            var result = new Dictionary<string, object>();
            uint session;
            ProcessIdToSessionId((uint)System.Diagnostics.Process.GetCurrentProcess().Id, out session);
            result["sessionId"] = session;
            var name = new StringBuilder(256);
            int needed;
            IntPtr threadDesktop = GetThreadDesktop(GetCurrentThreadId());
            result["threadDesktop"] = GetUserObjectInformation(threadDesktop, 2, name, name.Capacity * 2, out needed) ? name.ToString() : "?";
            IntPtr input = OpenInputDesktop(0, false, 0x0100);
            if (input == IntPtr.Zero)
            {
                result["inputDesktop"] = "OpenInputDesktop failed: " + Marshal.GetLastWin32Error();
            }
            else
            {
                name.Clear();
                result["inputDesktop"] = GetUserObjectInformation(input, 2, name, name.Capacity * 2, out needed) ? name.ToString() : "?";
                CloseDesktop(input);
            }
            result["foreground"] = Foreground();
            return result;
        }
    }

    /// <summary>
    /// Puts content on the clipboard as another application does: the clipboard is opened with a
    /// visible window of this process as its owner, so a clipboard manager attributes the change to
    /// this process rather than to the window that happens to be in the foreground. The window is
    /// off screen, never activated, and pumps messages on its own thread, so WM_DESTROYCLIPBOARD
    /// sent by the next writer's EmptyClipboard is answered while the agent waits on stdin.
    /// </summary>
    public static class ClipboardSource
    {
        public const string Title = "Clipboar test clipboard source";

        [StructLayout(LayoutKind.Sequential)]
        struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateWindowEx(uint exStyle, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
        [DllImport("user32.dll")] static extern int GetMessage(out MSG message, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG message);
        [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG message);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr owner);
        [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)] static extern bool EmptyClipboard();
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetClipboardData(uint format, IntPtr data);
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr handle);

        const uint WS_POPUP = 0x80000000, WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x08000000;
        const int SW_SHOWNOACTIVATE = 4;
        const uint CF_UNICODETEXT = 13, CF_DIB = 8, GMEM_MOVEABLE = 0x2;

        static readonly object Gate = new object();
        static IntPtr window = IntPtr.Zero;

        public static IntPtr Window()
        {
            lock (Gate)
            {
                if (window != IntPtr.Zero) return window;
                var created = new ManualResetEventSlim(false);
                Exception failure = null;
                var thread = new Thread(() =>
                {
                    IntPtr hwnd = CreateWindowEx(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, "STATIC", Title, WS_POPUP, -32000, -32000, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                    if (hwnd == IntPtr.Zero) failure = new Win32Exception(Marshal.GetLastWin32Error(), "CreateWindowEx failed");
                    else { ShowWindow(hwnd, SW_SHOWNOACTIVATE); window = hwnd; }
                    created.Set();
                    if (hwnd == IntPtr.Zero) return;
                    MSG message;
                    while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref message); DispatchMessage(ref message); }
                });
                thread.IsBackground = true;
                thread.SetApartmentState(ApartmentState.STA);
                thread.Start();
                created.Wait();
                if (failure != null) throw failure;
                return window;
            }
        }

        static IntPtr Global(byte[] bytes)
        {
            IntPtr handle = GlobalAlloc(GMEM_MOVEABLE, new UIntPtr((uint)bytes.Length));
            if (handle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "GlobalAlloc failed");
            IntPtr locked = GlobalLock(handle);
            try { Marshal.Copy(bytes, 0, locked, bytes.Length); }
            finally { GlobalUnlock(handle); }
            return handle;
        }

        /// <summary>Empties the clipboard as its owner and sets each (format, bytes) pair; none empties it.</summary>
        static Dictionary<string, object> Put(params KeyValuePair<uint, byte[]>[] formats)
        {
            IntPtr owner = Window();
            bool open = false;
            for (int i = 0; i < 40 && !open; i++)
            {
                open = OpenClipboard(owner);
                if (!open) Thread.Sleep(50);
            }
            if (!open) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenClipboard failed");
            try
            {
                if (!EmptyClipboard()) throw new Win32Exception(Marshal.GetLastWin32Error(), "EmptyClipboard failed");
                foreach (var format in formats)
                {
                    IntPtr handle = Global(format.Value);
                    if (SetClipboardData(format.Key, handle) == IntPtr.Zero)
                    {
                        int error = Marshal.GetLastWin32Error();
                        GlobalFree(handle);
                        throw new Win32Exception(error, "SetClipboardData(" + format.Key + ") failed");
                    }
                }
            }
            finally { CloseClipboard(); }
            var result = new Dictionary<string, object>();
            result["sequence"] = GetClipboardSequenceNumber();
            result["owner"] = "0x" + GetClipboardOwner().ToInt64().ToString("X");
            result["source"] = "0x" + owner.ToInt64().ToString("X");
            return result;
        }

        public static Dictionary<string, object> Clear() { return Put(); }

        public static Dictionary<string, object> SetText(string text)
        {
            return Put(new KeyValuePair<uint, byte[]>(CF_UNICODETEXT, Encoding.Unicode.GetBytes(text + "\0")));
        }

        /// <summary>A 24-bit bottom-up CF_DIB from top-down rows of `stride` bytes (BGR, 4-byte aligned).</summary>
        public static Dictionary<string, object> SetBitmap24(int width, int height, int stride, byte[] topDown)
        {
            if (width <= 0 || height <= 0 || stride < width * 3 || stride % 4 != 0 || topDown.Length < stride * height)
                throw new ArgumentException("Invalid 24-bit bitmap rows");
            var dib = new byte[40 + stride * height];
            BitConverter.GetBytes(40).CopyTo(dib, 0);
            BitConverter.GetBytes(width).CopyTo(dib, 4);
            BitConverter.GetBytes(height).CopyTo(dib, 8);
            BitConverter.GetBytes((short)1).CopyTo(dib, 12);
            BitConverter.GetBytes((short)24).CopyTo(dib, 14);
            BitConverter.GetBytes(stride * height).CopyTo(dib, 20);
            for (int row = 0; row < height; row++)
                Buffer.BlockCopy(topDown, row * stride, dib, 40 + (height - 1 - row) * stride, stride);
            return Put(new KeyValuePair<uint, byte[]>(CF_DIB, dib));
        }

        public static Dictionary<string, object> SetSolid(int size, byte red, byte green, byte blue)
        {
            int stride = (size * 3 + 3) & ~3;
            var rows = new byte[stride * size];
            for (int row = 0; row < size; row++)
                for (int column = 0; column < size; column++)
                {
                    int offset = row * stride + column * 3;
                    rows[offset] = blue; rows[offset + 1] = green; rows[offset + 2] = red;
                }
            return SetBitmap24(size, size, stride, rows);
        }
    }
}
