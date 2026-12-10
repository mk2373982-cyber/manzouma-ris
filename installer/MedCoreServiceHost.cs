using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;

namespace MedCoreServiceWrapper
{
    public class MedCoreWindowsService : ServiceBase
    {
        private Process _serverProcess;

        public MedCoreWindowsService()
        {
            ServiceName = "MedCoreService";
            CanStop = true;
            CanPauseAndContinue = false;
            AutoLog = true;
        }

        protected override void OnStart(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string serverExe = Path.Combine(baseDir, "MedCore-Server.exe");
            string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            string anchorDir = Path.Combine(programData, "MedCore");
            string configPath = Path.Combine(anchorDir, "storage-config.json");

            // Administrator-chosen central storage (storage-config.json in the
            // stable ProgramData anchor) wins over the packaged default, so a
            // dedicated data drive (e.g. D:\MK-MedCore-Data) survives service
            // restarts and upgrades. Without a valid config the packaged
            // default (%PROGRAMDATA%\MedCore) applies unchanged — an unreadable
            // config never silently moves medical data anywhere else.
            string medCoreDataDir = anchorDir;
            bool hasStorageConfig = false;
            try
            {
                if (File.Exists(configPath))
                {
                    string json = File.ReadAllText(configPath);
                    var match = System.Text.RegularExpressions.Regex.Match(
                        json, "\"data_root\"\\s*:\\s*\"([^\"]+)\"");
                    if (match.Success)
                    {
                        string root = match.Groups[1].Value.Replace("\\\\", "\\").Trim();
                        if (root.Length > 0)
                        {
                            medCoreDataDir = root;
                            hasStorageConfig = true;
                        }
                    }
                }
            }
            catch
            {
                // Keep the default root; the server-side startup guard reports
                // missing data in Arabic instead of initializing an empty DB.
            }

            Directory.CreateDirectory(Path.Combine(medCoreDataDir, "data"));
            Directory.CreateDirectory(Path.Combine(medCoreDataDir, "uploads"));
            Directory.CreateDirectory(Path.Combine(medCoreDataDir, "branding"));
            Directory.CreateDirectory(Path.Combine(medCoreDataDir, "backups"));
            Directory.CreateDirectory(Path.Combine(medCoreDataDir, "logs"));

            var psi = new ProcessStartInfo
            {
                FileName = serverExe,
                WorkingDirectory = baseDir,
                CreateNoWindow = true,
                UseShellExecute = false
            };
            // Never inherit a stale manual override; export the resolved root
            // only when an administrator configuration actually exists.
            psi.EnvironmentVariables.Remove("MEDCORE_DATA_DIR");
            if (hasStorageConfig)
            {
                psi.EnvironmentVariables["MEDCORE_DATA_DIR"] = medCoreDataDir;
            }
            psi.EnvironmentVariables["MEDCORE_SERVICE_MODE"] = "1";
            psi.EnvironmentVariables["RIS_NO_AUTO_BROWSER"] = "1";
            // Windows 7 / 8.1: skip Node's unsupported-OS refusal inside the
            // background service; harmless on Windows 10/11.
            psi.EnvironmentVariables["NODE_SKIP_PLATFORM_CHECK"] = "1";
            if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PORT")))
            {
                psi.EnvironmentVariables["PORT"] = "3000";
            }

            _serverProcess = Process.Start(psi);
        }

        protected override void OnStop()
        {
            try
            {
                if (_serverProcess != null && !_serverProcess.HasExited)
                {
                    _serverProcess.Kill();
                    _serverProcess.WaitForExit(8000);
                }
            }
            catch
            {
                // Ignore teardown race if process already exited cleanly
            }
        }

        public static void Main()
        {
            ServiceBase.Run(new MedCoreWindowsService());
        }
    }
}
