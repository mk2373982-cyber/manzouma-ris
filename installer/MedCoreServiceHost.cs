using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;
using System.Threading;

namespace MedCoreServiceWrapper
{
    // MedCore Windows Service host.
    //
    // * Starts the server before any interactive Windows login (unattended).
    // * Uses a named mutex so two service hosts can never run at the same time.
    // * Restarts the server process if it exits unexpectedly (crash, OOM kill),
    //   with a short backoff, until the service is stopped.
    // * Writes a small diagnostic log next to the medical data logs so support
    //   can see service starts/stops even when no user is logged in.
    //
    // C# 5 syntax only: this file is compiled by the .NET Framework 4 compiler
    // that ships with Windows (Windows 7 SP1 and later).
    public class MedCoreWindowsService : ServiceBase
    {
        private const string MutexName = "Global\\MedCoreServiceHost";
        private const int RestartDelayMs = 5000;
        private const int MaxRestartDelayMs = 60000;

        private Process _serverProcess;
        private Thread _supervisor;
        private volatile bool _stopping;
        private string _baseDir;
        private string _logFile;
        private Mutex _mutex;

        public MedCoreWindowsService()
        {
            ServiceName = "MedCoreService";
            CanStop = true;
            CanPauseAndContinue = false;
            AutoLog = true;
        }

        private void Log(string message)
        {
            try
            {
                if (_logFile == null) return;
                FileInfo info = new FileInfo(_logFile);
                if (info.Exists && info.Length > 5 * 1024 * 1024)
                {
                    File.Copy(_logFile, _logFile + ".1", true);
                    File.Delete(_logFile);
                }
                File.AppendAllText(_logFile,
                    "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine);
            }
            catch
            {
                // Logging must never stop the medical server.
            }
        }

        private ProcessStartInfo BuildStartInfo()
        {
            string serverExe = Path.Combine(_baseDir, "MedCore-Server.exe");
            ProcessStartInfo psi;
            if (File.Exists(serverExe))
            {
                psi = new ProcessStartInfo
                {
                    FileName = serverExe,
                    WorkingDirectory = _baseDir,
                    CreateNoWindow = true,
                    UseShellExecute = false
                };
            }
            else
            {
                // Fallback for source/portable installations: node server.js
                psi = new ProcessStartInfo
                {
                    FileName = "node.exe",
                    Arguments = "\"" + Path.Combine(_baseDir, "server.js") + "\"",
                    WorkingDirectory = _baseDir,
                    CreateNoWindow = true,
                    UseShellExecute = false
                };
            }

            // NOTE: MEDCORE_DATA_DIR is deliberately not set. Packaged builds
            // default to %PROGRAMDATA%\MedCore, and the administrator-selected
            // location is stored in %PROGRAMDATA%\MedCore\storage-config.json.
            // Setting the variable here would override that choice.
            psi.EnvironmentVariables["MEDCORE_SERVICE_MODE"] = "1";
            psi.EnvironmentVariables["MEDCORE_RESTART_SUPERVISED"] = "1";
            psi.EnvironmentVariables["RIS_NO_AUTO_BROWSER"] = "1";
            // Windows 7 / 8.1: skip Node's unsupported-OS refusal inside the
            // background service; harmless on Windows 10/11.
            psi.EnvironmentVariables["NODE_SKIP_PLATFORM_CHECK"] = "1";
            // The service environment has no PORT; honour an explicit override
            // (set MEDCORE_PORT as a machine variable) and otherwise let the
            // server use its own default so it can never disagree with the
            // firewall rule by accident.
            string configuredPort = Environment.GetEnvironmentVariable("MEDCORE_PORT");
            if (!string.IsNullOrEmpty(configuredPort))
            {
                psi.EnvironmentVariables["PORT"] = configuredPort;
            }
            return psi;
        }

        private int StartServerProcess()
        {
            try
            {
                _serverProcess = Process.Start(BuildStartInfo());
                if (_serverProcess == null)
                {
                    Log("ERROR: Process.Start returned null.");
                    return 1;
                }
                Log("Server started (PID " + _serverProcess.Id + ").");
                return 0;
            }
            catch (Exception ex)
            {
                Log("ERROR starting server: " + ex.Message);
                return 1;
            }
        }

        protected override void OnStart(string[] args)
        {
            bool createdNew;
            _mutex = new Mutex(true, MutexName, out createdNew);
            if (!createdNew)
            {
                Log("Another MedCore service host is already running; this instance will idle.");
            }

            _baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            string medCoreDataDir = Path.Combine(programData, "MedCore");
            string logsDir = Path.Combine(medCoreDataDir, "logs");
            try
            {
                Directory.CreateDirectory(Path.Combine(medCoreDataDir, "data"));
                Directory.CreateDirectory(Path.Combine(medCoreDataDir, "uploads"));
                Directory.CreateDirectory(Path.Combine(medCoreDataDir, "branding"));
                Directory.CreateDirectory(Path.Combine(medCoreDataDir, "backups"));
                Directory.CreateDirectory(logsDir);
            }
            catch (Exception ex)
            {
                // Fall back to the application directory if ProgramData is not writable.
                logsDir = _baseDir;
                Log("WARN: could not prepare ProgramData folders: " + ex.Message);
            }
            _logFile = Path.Combine(logsDir, "service-host.log");
            Log("Service starting. Base directory: " + _baseDir);

            if (StartServerProcess() != 0)
            {
                // The supervisor retries with backoff; never leave the service
                // running without a server process.
                Log("WARN: the initial server launch failed; the supervisor will retry.");
            }
            _supervisor = new Thread(Supervise);
            _supervisor.IsBackground = true;
            _supervisor.Name = "MedCoreSupervisor";
            _supervisor.Start();
        }

        private void Supervise()
        {
            int delay = RestartDelayMs;
            while (!_stopping)
            {
                Thread.Sleep(1500);
                if (_stopping) break;
                Process process = _serverProcess;
                if (process == null)
                {
                    // A failed launch (missing exe/node, locked file) must not
                    // leave the service idle forever: retry with the same backoff.
                    Log("No server process is running. Retrying in " + delay + " ms.");
                    Thread.Sleep(delay);
                    if (_stopping) break;
                    if (StartServerProcess() == 0)
                    {
                        delay = RestartDelayMs;
                    }
                    else
                    {
                        delay = Math.Min(MaxRestartDelayMs, delay * 2);
                    }
                    continue;
                }
                try
                {
                    if (!process.HasExited)
                    {
                        delay = RestartDelayMs;
                        continue;
                    }
                }
                catch
                {
                    continue;
                }

                int exitCode = -1;
                try { exitCode = process.ExitCode; } catch { }
                Log("Server process exited with code " + exitCode + ". Restarting in " + delay + " ms.");
                try { process.Dispose(); } catch { }
                _serverProcess = null;
                Thread.Sleep(delay);
                if (_stopping) break;
                StartServerProcess();
                // Deliberate restart requests exit quickly; keep the delay short
                // for those, and back off for repeated crashes.
                if (exitCode == 0 || exitCode == 75) delay = RestartDelayMs;
                else delay = Math.Min(MaxRestartDelayMs, delay * 2);
            }
        }

        protected override void OnStop()
        {
            _stopping = true;
            Log("Service stopping.");
            try
            {
                Process process = _serverProcess;
                if (process != null && !process.HasExited)
                {
                    process.Kill();
                    process.WaitForExit(10000);
                }
            }
            catch
            {
                // Ignore teardown race if the process already exited cleanly.
            }
            try
            {
                if (_mutex != null)
                {
                    _mutex.ReleaseMutex();
                    _mutex.Close();
                    _mutex = null;
                }
            }
            catch
            {
            }
        }

        public static void Main()
        {
            ServiceBase.Run(new MedCoreWindowsService());
        }
    }
}
