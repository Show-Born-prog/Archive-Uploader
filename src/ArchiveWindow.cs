using System;
using System.IO;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using System.Threading;
using System.Windows.Forms;

internal static class ArchiveWindow
{
    [STAThread]
    private static int Main(string[] arguments)
    {
        var scheduled = arguments.Length == 2 && arguments[0] == "--scheduled";
        try
        {
            var directory = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..", ".."));
            var windowScript = Path.Combine(directory, "src", scheduled ? "app-scheduled-window.ps1" : "app-window.ps1");
            if (!File.Exists(windowScript))
                throw new FileNotFoundException();

            var session = InitialSessionState.CreateDefault();
            session.AuthorizationManager = new AuthorizationManager("Archive-Uploader");
            using (var runspace = RunspaceFactory.CreateRunspace(session))
            {
                runspace.ApartmentState = ApartmentState.STA;
                runspace.ThreadOptions = PSThreadOptions.UseCurrentThread;
                runspace.Open();
                using (var script = PowerShell.Create())
                {
                    script.Runspace = runspace;
                    script.AddCommand(windowScript);
                    if (scheduled)
                        script.AddParameter("DataDirectory", arguments[1]).AddParameter("Executable", Application.ExecutablePath);
                    var result = script.Invoke();
                    if (script.HadErrors)
                        throw new InvalidOperationException();
                    if (scheduled)
                        return result.Count == 1 && result[0].BaseObject is int ? (int)result[0].BaseObject : 1;
                }
            }
            return 0;
        }
        catch (Exception)
        {
            if (scheduled)
                return 1;
            MessageBox.Show("画面を起動できませんでした。アプリのフォルダーとWindows PowerShellの状態を確認してください。",
                "Archive-Uploader", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
