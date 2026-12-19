using System;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace FiciLauncher
{
    /// <summary>
    /// Tiny entry point for "浮词.exe".
    ///
    /// Why a launcher instead of making the Electron binary itself 浮词.exe:
    ///  - Electron switches into plain Node.js mode when the parent process has
    ///    ELECTRON_RUN_AS_NODE=1. That variable is commonly inherited when an app
    ///    is opened from another Electron/development tool. In that mode a GUI
    ///    launch can exit silently before any window is shown, so we remove it
    ///    for the child process.
    ///  - On locked-down machines Electron's Chromium sandbox sometimes fails
    ///    during startup. If the first process dies quickly, retry once with
    ///    --no-sandbox. Normal launches keep the sandbox enabled.
    ///
    /// This executable has no UI. It starts "浮词-app.exe" (the Electron app)
    /// next to itself and exits shortly afterwards.
    /// </summary>
    internal static class Program
    {
        private const string AppExeName = "浮词-app.exe";
        private const string ErrorLogName = "launcher-error.log";

        [STAThread]
        private static int Main(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string appExe = Path.Combine(baseDir, AppExeName);
            if (!File.Exists(appExe))
            {
                WriteError(baseDir, "找不到 " + AppExeName);
                return 2;
            }

            bool waitForChild = string.Equals(
                Environment.GetEnvironmentVariable("FICI_LAUNCHER_WAIT"), "1", StringComparison.Ordinal);
            string argLine = JoinArguments(args);

            int first = StartAndObserve(appExe, argLine, baseDir, waitForChild);
            if (first == 0) return 0;

            StringBuilder log = new StringBuilder();
            log.AppendLine("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 首次启动退出代码: " + first);

            // If the app was already told to disable the sandbox, don't retry.
            if (argLine.IndexOf("--no-sandbox", StringComparison.OrdinalIgnoreCase) < 0)
            {
                string retryArgs = (argLine.Length > 0 ? argLine + " " : "") + "--no-sandbox";
                int second = StartAndObserve(appExe, retryArgs, baseDir, waitForChild);
                if (second != 0)
                {
                    log.AppendLine("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 兼容模式退出代码: " + second);
                    WriteError(baseDir, log.ToString());
                }
            }
            else
            {
                WriteError(baseDir, log.ToString());
            }
            return 0;
        }

        private static int StartAndObserve(string exe, string arguments, string workDir, bool waitForChild)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = exe,
                    Arguments = arguments,
                    WorkingDirectory = workDir,
                    UseShellExecute = false,
                    CreateNoWindow = false,
                };
                // Never let an inherited Electron development environment turn
                // the GUI application into a silent Node.js process.
                psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");

                using (Process p = Process.Start(psi))
                {
                    if (p == null) return -1;
                    if (waitForChild)
                    {
                        p.WaitForExit();
                        return p.ExitCode;
                    }
                    // A quick non-zero exit means startup failed before the app
                    // could keep running. If it stays alive for 2.5 seconds the
                    // launcher's job is done.
                    if (p.WaitForExit(2500)) return p.ExitCode;
                    return 0;
                }
            }
            catch (Exception ex)
            {
                WriteError(workDir, ex.GetType().Name + ": " + ex.Message);
                return -1;
            }
        }

        private static void WriteError(string dir, string message)
        {
            try
            {
                File.AppendAllText(
                    Path.Combine(dir, ErrorLogName),
                    "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch
            {
                // A diagnostic log must never prevent launching the app.
            }
        }

        private static string JoinArguments(string[] args)
        {
            if (args == null || args.Length == 0) return string.Empty;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < args.Length; i++)
            {
                if (i > 0) sb.Append(' ');
                sb.Append(Quote(args[i]));
            }
            return sb.ToString();
        }

        private static string Quote(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            bool needsQuote = false;
            foreach (char c in arg)
            {
                if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
                {
                    needsQuote = true;
                    break;
                }
            }
            if (!needsQuote) return arg;

            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }
}
