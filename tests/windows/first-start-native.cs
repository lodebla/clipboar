using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Diagnostics;

// A process started as another account, with the members first-start-smoke.ps1 reads from the
// System.Diagnostics.Process that Start-Process returns.
public sealed class AccountProcess {
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  readonly IntPtr handle;
  public AccountProcess(IntPtr handle, int id) { this.handle = handle; Id = id; }
  public int Id { get; private set; }
  public IntPtr Handle { get { return handle; } }
  public bool HasExited { get { return WaitForSingleObject(handle, 0) == 0; } }
  public int ExitCode { get { int code; GetExitCodeProcess(handle, out code); return code; } }
  public DateTime StartTime { get { long c, e, k, u; GetProcessTimes(handle, out c, out e, out k, out u); return DateTime.FromFileTime(c); } }
  public DateTime ExitTime { get { long c, e, k, u; GetProcessTimes(handle, out c, out e, out k, out u); return DateTime.FromFileTime(e); } }
  public bool WaitForExit(int milliseconds) { return WaitForSingleObject(handle, (uint)milliseconds) == 0; }
  public void WaitForExit() { WaitForSingleObject(handle, 0xFFFFFFFF); }
  public void Refresh() { }
  public string MainWindowTitle { get { try { return Process.GetProcessById(Id).MainWindowTitle; } catch { return ""; } } }
}

// Token and top-level window inspection for first-start-smoke.ps1 (standard-user runs).
public static class FirstStartNative {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int returned);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern bool IsTokenRestricted(IntPtr token);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string reserved, desktop, title;
    public int x, y, xSize, ySize, xCountChars, yCountChars, fillAttribute, flags;
    public short showWindow, reserved2Size; public IntPtr reserved2, stdInput, stdOutput, stdError;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInformation { public IntPtr process, thread; public int processId, threadId; }
  [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int length; public IntPtr descriptor; public int inherit; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessWithLogonW(string user, string domain, string password, int logonFlags, string application,
    StringBuilder commandLine, int creationFlags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes attributes, uint disposition, uint flags, IntPtr template);

  static IntPtr OutputFile(string path) {
    if (string.IsNullOrEmpty(path)) return IntPtr.Zero;
    var attributes = new SecurityAttributes { length = Marshal.SizeOf(typeof(SecurityAttributes)), inherit = 1 };
    IntPtr file = CreateFileW(path, 0x40000000, 3, ref attributes, 2, 0x80, IntPtr.Zero); // GENERIC_WRITE, share r/w, CREATE_ALWAYS
    if (file == new IntPtr(-1)) throw new Exception("CreateFile(" + path + "): error " + Marshal.GetLastWin32Error());
    return file;
  }

  // runas-style start: CreateProcessWithLogonW with LOGON_WITH_PROFILE and no environment block, so the
  // process gets the environment built from the account's own profile, on the caller's window station and
  // desktop (lpDesktop NULL: the function grants the account access to them).
  public static AccountProcess StartAs(string user, string domain, string password, string application, string commandLine,
      string directory, string stdout, string stderr) {
    IntPtr output = OutputFile(stdout), error = OutputFile(stderr);
    try {
      var startup = new StartupInfo();
      startup.cb = Marshal.SizeOf(typeof(StartupInfo));
      if (output != IntPtr.Zero || error != IntPtr.Zero) { startup.flags = 0x100; startup.stdOutput = output; startup.stdError = error; }
      ProcessInformation info;
      if (!CreateProcessWithLogonW(user, domain, password, 1, application, new StringBuilder(commandLine), 0, IntPtr.Zero, directory, ref startup, out info))
        throw new Exception("CreateProcessWithLogonW(" + commandLine + "): error " + Marshal.GetLastWin32Error());
      CloseHandle(info.thread);
      return new AccountProcess(info.process, info.processId);
    } finally {
      if (output != IntPtr.Zero) CloseHandle(output);
      if (error != IntPtr.Zero) CloseHandle(error);
    }
  }

  static IntPtr TokenInfo(IntPtr token, int infoClass) {
    int length;
    GetTokenInformation(token, infoClass, IntPtr.Zero, 0, out length);
    if (length == 0) throw new Exception("GetTokenInformation(" + infoClass + ") size: error " + Marshal.GetLastWin32Error());
    IntPtr buffer = Marshal.AllocHGlobal(length);
    if (!GetTokenInformation(token, infoClass, buffer, length, out length)) {
      int error = Marshal.GetLastWin32Error();
      Marshal.FreeHGlobal(buffer);
      throw new Exception("GetTokenInformation(" + infoClass + "): error " + error);
    }
    return buffer;
  }

  static string Account(SecurityIdentifier sid) {
    try { return sid.Translate(typeof(NTAccount)).Value + " (" + sid.Value + ")"; } catch { return sid.Value; }
  }

  // The primary token of a process: user, integrity level, elevation, session, restriction, groups.
  public static Dictionary<string, object> Token(int pid) {
    var result = new Dictionary<string, object>();
    IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (process == IntPtr.Zero) throw new Exception("OpenProcess(" + pid + "): error " + Marshal.GetLastWin32Error());
    IntPtr token;
    if (!OpenProcessToken(process, 0x0008, out token)) { // TOKEN_QUERY
      int error = Marshal.GetLastWin32Error();
      CloseHandle(process);
      throw new Exception("OpenProcessToken(" + pid + "): error " + error);
    }
    try {
      IntPtr buffer = TokenInfo(token, 1); // TokenUser
      var user = new SecurityIdentifier(Marshal.ReadIntPtr(buffer));
      result["user"] = Account(user); result["userSid"] = user.Value;
      Marshal.FreeHGlobal(buffer);
      buffer = TokenInfo(token, 25); // TokenIntegrityLevel
      IntPtr label = Marshal.ReadIntPtr(buffer);
      int count = Marshal.ReadByte(GetSidSubAuthorityCount(label));
      int rid = Marshal.ReadInt32(GetSidSubAuthority(label, (uint)(count - 1)));
      result["integritySid"] = new SecurityIdentifier(label).Value;
      result["integrityRid"] = rid;
      result["integrity"] = rid >= 0x4000 ? "System" : rid >= 0x3000 ? "High" : rid >= 0x2100 ? "Medium Plus" : rid >= 0x2000 ? "Medium" : rid >= 0x1000 ? "Low" : "Untrusted";
      Marshal.FreeHGlobal(buffer);
      buffer = TokenInfo(token, 20); result["elevated"] = Marshal.ReadInt32(buffer) != 0; Marshal.FreeHGlobal(buffer); // TokenElevation
      buffer = TokenInfo(token, 18); // TokenElevationType
      int type = Marshal.ReadInt32(buffer);
      result["elevationType"] = type == 1 ? "Default" : type == 2 ? "Full" : type == 3 ? "Limited" : type.ToString();
      Marshal.FreeHGlobal(buffer);
      buffer = TokenInfo(token, 12); result["sessionId"] = Marshal.ReadInt32(buffer); Marshal.FreeHGlobal(buffer); // TokenSessionId
      result["restricted"] = IsTokenRestricted(token);
      buffer = TokenInfo(token, 2); // TokenGroups: DWORD count, SID_AND_ATTRIBUTES[] at pointer alignment
      int groupCount = Marshal.ReadInt32(buffer);
      var groups = new List<string>();
      bool admin = false;
      for (int i = 0; i < groupCount; i++) {
        IntPtr entry = IntPtr.Add(buffer, IntPtr.Size + i * 2 * IntPtr.Size);
        var sid = new SecurityIdentifier(Marshal.ReadIntPtr(entry));
        uint attributes = (uint)Marshal.ReadInt32(entry, IntPtr.Size);
        var flags = new List<string>();
        if ((attributes & 0x4) != 0) flags.Add("enabled");
        if ((attributes & 0x10) != 0) flags.Add("deny-only");
        if ((attributes & 0x20) != 0) flags.Add("integrity");
        if ((attributes & 0xC0000000) == 0xC0000000) flags.Add("logon-id");
        if (sid.Value == "S-1-5-32-544" && (attributes & 0x10) == 0) admin = true;
        groups.Add(Account(sid) + " [" + string.Join(",", flags) + "]");
      }
      Marshal.FreeHGlobal(buffer);
      result["groups"] = groups.ToArray();
      result["administratorsEnabled"] = admin;
    } finally { CloseHandle(token); CloseHandle(process); }
    return result;
  }

  delegate bool EnumProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string className, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindowLongPtrW(IntPtr window, int index);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr window, out uint key, out byte alpha, out uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }

  static Dictionary<string, object> Describe(IntPtr window, string where) {
    var title = new StringBuilder(512); GetWindowTextW(window, title, title.Capacity);
    var cls = new StringBuilder(256); GetClassNameW(window, cls, cls.Capacity);
    uint pid; GetWindowThreadProcessId(window, out pid);
    Rect rect; GetWindowRect(window, out rect);
    long style = GetWindowLongPtrW(window, -16).ToInt64();
    long exStyle = GetWindowLongPtrW(window, -20).ToInt64();
    int cloaked = 0; DwmGetWindowAttribute(window, 14, out cloaked, 4); // DWMWA_CLOAKED
    uint key, flags; byte alpha;
    bool layeredInfo = GetLayeredWindowAttributes(window, out key, out alpha, out flags);
    IntPtr owner = GetWindow(window, 4); // GW_OWNER
    bool visible = IsWindowVisible(window);
    bool iconic = IsIconic(window);
    int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    bool intersects = width > 0 && height > 0 && rect.Left < vx + vw && rect.Right > vx && rect.Top < vy + vh && rect.Bottom > vy;
    bool tool = (exStyle & 0x80) != 0, app = (exStyle & 0x40000) != 0, noActivate = (exStyle & 0x08000000) != 0;
    // Shell rules: the taskbar and Alt+Tab list visible, uncloaked windows that are WS_EX_APPWINDOW, or
    // unowned and neither WS_EX_TOOLWINDOW nor WS_EX_NOACTIVATE.
    bool listed = visible && cloaked == 0 && (app || (owner == IntPtr.Zero && !tool && !noActivate));
    var d = new Dictionary<string, object>();
    d["hwnd"] = "0x" + window.ToInt64().ToString("X"); d["where"] = where; d["pid"] = (int)pid;
    d["title"] = title.ToString(); d["className"] = cls.ToString();
    d["style"] = "0x" + style.ToString("X8"); d["exStyle"] = "0x" + exStyle.ToString("X8");
    d["rect"] = rect.Left + "," + rect.Top + " " + width + "x" + height;
    d["left"] = rect.Left; d["top"] = rect.Top; d["width"] = width; d["height"] = height;
    d["visible"] = visible; d["iconic"] = iconic; d["cloaked"] = cloaked; d["owner"] = "0x" + owner.ToInt64().ToString("X");
    d["toolWindow"] = tool; d["appWindow"] = app; d["noActivate"] = noActivate;
    d["layered"] = (exStyle & 0x80000) != 0; d["transparent"] = (exStyle & 0x20) != 0;
    d["layeredAlpha"] = layeredInfo ? (object)("alpha=" + alpha + " flags=0x" + flags.ToString("X")) : "not set";
    // Geometry only: visible, not minimized or cloaked, and intersecting the virtual screen. A layered window
    // also needs SetLayeredWindowAttributes or UpdateLayeredWindow before anything is drawn.
    d["inScreenArea"] = visible && !iconic && cloaked == 0 && intersects;
    d["taskbarOrAltTab"] = listed;
    return d;
  }

  // The top-level window that receives mouse input at a screen point (WS_EX_TRANSPARENT layered windows
  // are skipped by hit testing).
  public static Dictionary<string, object> WindowAt(int x, int y) {
    IntPtr window = WindowFromPoint(new Point { X = x, Y = y });
    var d = new Dictionary<string, object>();
    var title = new StringBuilder(512); GetWindowTextW(window, title, title.Capacity);
    var cls = new StringBuilder(256); GetClassNameW(window, cls, cls.Capacity);
    uint pid; GetWindowThreadProcessId(window, out pid);
    d["hwnd"] = "0x" + window.ToInt64().ToString("X"); d["pid"] = (int)pid; d["title"] = title.ToString(); d["className"] = cls.ToString();
    return d;
  }

  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int width, int height);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
  [DllImport("gdi32.dll", SetLastError = true)] static extern bool BitBlt(IntPtr dst, int x, int y, int width, int height, IntPtr src, int sx, int sy, uint rop);
  [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr dc, IntPtr bitmap, uint start, uint lines, byte[] bits, ref BitmapInfoHeader info, uint usage);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [StructLayout(LayoutKind.Sequential)] struct BitmapInfoHeader { public int size, width, height; public short planes, bitCount; public int compression, sizeImage, xPels, yPels, colorsUsed, colorsImportant; }

  // Screen pixels of a rectangle (32-bit BGRX, rows top-down), copied with SRCCOPY | CAPTUREBLT so that
  // layered windows are included.
  public static byte[] ScreenPixels(int x, int y, int width, int height) {
    IntPtr screen = GetDC(IntPtr.Zero);
    IntPtr memory = CreateCompatibleDC(screen);
    IntPtr bitmap = CreateCompatibleBitmap(screen, width, height);
    IntPtr old = SelectObject(memory, bitmap);
    try {
      if (!BitBlt(memory, 0, 0, width, height, screen, x, y, 0x00CC0020 | 0x40000000)) throw new Exception("BitBlt: error " + Marshal.GetLastWin32Error());
      SelectObject(memory, old);
      old = IntPtr.Zero;
      var header = new BitmapInfoHeader { size = 40, width = width, height = -height, planes = 1, bitCount = 32 };
      var bits = new byte[width * height * 4];
      if (GetDIBits(memory, bitmap, 0, (uint)height, bits, ref header, 0) != height) throw new Exception("GetDIBits failed");
      return bits;
    } finally {
      if (old != IntPtr.Zero) SelectObject(memory, old);
      DeleteObject(bitmap); DeleteDC(memory); ReleaseDC(IntPtr.Zero, screen);
    }
  }

  // Top-level windows (EnumWindows) and message-only windows (HWND_MESSAGE) of the given processes.
  public static List<Dictionary<string, object>> Windows(int[] pids) {
    var wanted = new HashSet<uint>();
    foreach (int pid in pids) wanted.Add((uint)pid);
    var result = new List<Dictionary<string, object>>();
    EnumWindows((window, parameter) => {
      uint pid; GetWindowThreadProcessId(window, out pid);
      if (wanted.Contains(pid)) result.Add(Describe(window, "top-level"));
      return true;
    }, IntPtr.Zero);
    IntPtr after = IntPtr.Zero;
    for (int guard = 0; guard < 4096; guard++) {
      after = FindWindowExW(new IntPtr(-3), after, null, null);
      if (after == IntPtr.Zero) break;
      uint pid; GetWindowThreadProcessId(after, out pid);
      if (wanted.Contains(pid)) result.Add(Describe(after, "message-only"));
    }
    return result;
  }
}
