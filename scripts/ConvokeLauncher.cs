using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("Convoke")]
[assembly: AssemblyProduct("Convoke")]
[assembly: AssemblyFileVersion("1.0.0.0")]

internal static class ConvokeLauncher
{
    [STAThread]
    private static void Main()
    {
        string appDirectory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string localData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string runtime = Path.Combine(localData, "Convoke", "Runtime", "45.5.0", "electron.exe");

        if (!File.Exists(runtime))
        {
            runtime = Path.Combine(appDirectory, "node_modules", "electron", "dist", "electron.exe");
        }

        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = runtime,
                Arguments = "\"" + appDirectory + "\"",
                WorkingDirectory = appDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Convoke could not start", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
