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
    // included with supported Windows 10+ systems.
    public class MedCoreWindowsService : ServiceBase
    {
        private const string MutexName = "Global\\MedCoreServiceHost";
        private const int RestartDelayMs = 5000;
        private const int MaxRestartDelayMs = 60000;

        private readonly object _lifecycleLock = new object();
        private Process _serverProcess;
        private Thread _supervisor;
        private volatile bool _stopping;
        private string _baseDir;
        private string _logFile;
        private string _logsDir;
        private Mutex _mutex;

        public MedCoreWindowsService()
        {
            ServiceName = "MedCoreService";
            CanStop = true;
            CanShutdown = true;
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
            // The stop channel lives beside the host's service log, in a tree
            // protected to SYSTEM/Administrators by the installer. Do not let
            // the server watch a configurable medical-data logs directory.
            psi.EnvironmentVariables["MEDCORE_SERVICE_STOP_FILE"] = Path.Combine(_logsDir, "shutdown.request");
            psi.EnvironmentVariables["RIS_NO_AUTO_BROWSER"] = "1";
            // The service environment has no PORT; honour an explicit override
            // (set MEDCORE_PORT as a machine variable) and otherwise let the
            // server use its own default; remote clients must use the local
            // HTTPS proxy rather than opening the backend port.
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
                string stopRequestFile = Path.Combine(_logsDir ?? _baseDir, "shutdown.request");
                if (File.Exists(stopRequestFile))
                {
                    File.Delete(stopRequestFile);
                    Log("Removed a stale graceful-stop request before starting the server.");
                }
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
            _logsDir = logsDir;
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
                    lock (_lifecycleLock)
                    {
                        if (_stopping) break;
                        if (StartServerProcess() == 0)
                        {
                            delay = RestartDelayMs;
                        }
                        else
                        {
                            delay = Math.Min(MaxRestartDelayMs, delay * 2);
                        }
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
                lock (_lifecycleLock)
                {
                    if (_stopping) break;
                    _serverProcess = null;
                }
                Thread.Sleep(delay);
                // The service may have been asked to stop while we slept: never
                // start a new server process for a stopping service (that would
                // leave an orphan server holding the port and the lock file).
                lock (_lifecycleLock)
                {
                    if (_stopping) break;
                    StartServerProcess();
                }
                // Deliberate restart requests exit quickly; keep the delay short
                // for those, and back off for repeated crashes.
                if (exitCode == 0 || exitCode == 75) delay = RestartDelayMs;
                else delay = Math.Min(MaxRestartDelayMs, delay * 2);
            }
        }

        // Ask the Node process to close SQLite/HTTP cleanly before we escalate.
        // Killing it outright is what a service stop/shutdown used to do, and a
        // kill during a WAL checkpoint can lose the last committed transaction.
        private bool RequestGracefulShutdown(Process process, int timeoutMs)
        {
            try
            {
                if (_logsDir != null)
                {
                    Directory.CreateDirectory(_logsDir);
                    File.WriteAllText(Path.Combine(_logsDir, "shutdown.request"),
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
                }
            }
            catch (Exception ex)
            {
                Log("WARN: could not write the graceful shutdown request: " + ex.Message);
                return false;
            }
            try
            {
                return process.WaitForExit(timeoutMs);
            }
            catch
            {
                return false;
            }
        }

        private void StopServerProcess()
        {
            Process process;
            lock (_lifecycleLock)
            {
                _stopping = true;
                process = _serverProcess;
            }
            if (process == null)
            {
                return;
            }
            try
            {
                if (!process.HasExited)
                {
                    if (!RequestGracefulShutdown(process, 12000))
                    {
                        Log("WARN: the server did not exit after the graceful request; terminating it.");
                        try { process.Kill(); } catch { }
                        process.WaitForExit(8000);
                    }
                    else
                    {
                        Log("Server exited gracefully.");
                    }
                }
            }
            catch
            {
                // Ignore teardown race if the process already exited cleanly.
            }
            // The supervisor must not outlive the service: wait for it so it
            // cannot launch a replacement server after we return.
            try
            {
                Thread supervisor = _supervisor;
                if (supervisor != null && supervisor.IsAlive && supervisor != Thread.CurrentThread)
                {
                    supervisor.Join(5000);
                }
            }
            catch
            {
            }
            try
            {
                process.Dispose();
            }
            catch
            {
            }
        }

        protected override void OnStop()
        {
            Log("Service stopping.");
            StopServerProcess();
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

        // Windows shutdown/restart notifications arrive here instead of OnStop.
        // Without CanShutdown = true the SCM simply terminates the process.
        protected override void OnShutdown()
        {
            Log("System shutdown requested.");
            StopServerProcess();
        }

        public static void Main()
        {
            ServiceBase.Run(new MedCoreWindowsService());
        }
    }
}
