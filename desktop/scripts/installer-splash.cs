// Perseus-branded splash for the Windows installer.
// package-desktop.mjs embeds this exe into the electron-builder NSIS installer and patches
// installSection.nsh to hide the stock NSIS pages and launch this splash while the inner
// installer runs. The splash only paints the custom dark card, animates the progress bar and
// closes when its parent installer process exits (after the installer opened Kou).
// Written in C# 5 syntax so the stock .NET Framework csc.exe bundled with Windows can compile it.

using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace KouInstaller
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            int parentPid;
            if (args.Length < 1 || !int.TryParse(args[0], out parentPid))
            {
                MessageBox.Show("Kou installer splash: missing parent process id.", "Kou", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }

            string version = args.Length > 1 ? args[1] : "";
            Application.Run(new SplashForm(parentPid, version));
            return Environment.ExitCode;
        }
    }

    internal sealed class SplashForm : Form
    {
        private readonly int parentPid;
        private readonly string version;
        private readonly bool spanish;
        private readonly System.Windows.Forms.Timer timer;
        private readonly Font titleFont;
        private readonly Font subtitleFont;
        private readonly Font statusFont;
        private readonly Bitmap logo;
        private readonly string statusText;
        private float phase;
        private bool installing = true;

        public SplashForm(int parentPid, string version)
        {
            this.parentPid = parentPid;
            this.version = version ?? "";
            string language = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
            spanish = string.Equals(language, "es", StringComparison.OrdinalIgnoreCase);

            Text = "Kou";
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(500, 300);
            BackColor = Color.FromArgb(24, 21, 18);
            DoubleBuffered = true;
            ShowInTaskbar = true;
            try
            {
                base.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                // Missing icon only affects the taskbar button.
            }

            titleFont = new Font("Segoe UI", 28f, FontStyle.Bold, GraphicsUnit.Point);
            subtitleFont = new Font("Segoe UI", 10.5f, FontStyle.Regular, GraphicsUnit.Point);
            statusFont = new Font("Segoe UI", 10f, FontStyle.Regular, GraphicsUnit.Point);
            logo = LoadLogo();
            statusText = L("Installing Kou...", "Instalando Kou...");

            using (GraphicsPath shape = RoundedPath(new RectangleF(0f, 0f, ClientSize.Width, ClientSize.Height), 18f))
            {
                Region = new System.Drawing.Region(shape);
            }

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 30;
            timer.Tick += delegate
            {
                phase += 0.022f;
                if (phase > 1f) phase -= 1f;
                Invalidate();
            };

            Shown += async (sender, e) =>
            {
                timer.Start();
                await WaitForParentAsync();
            };

            FormClosing += delegate(object sender, FormClosingEventArgs e)
            {
                if (installing) e.Cancel = true;
            };

            KeyPreview = true;
            KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (!installing && e.KeyCode == Keys.Escape) Close();
            };
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= 0x00020000; // CS_DROPSHADOW
                return cp;
            }
        }

        private string L(string en, string es)
        {
            return spanish ? es : en;
        }

        private static Bitmap LoadLogo()
        {
            try
            {
                Assembly assembly = Assembly.GetExecutingAssembly();
                using (Stream stream = assembly.GetManifestResourceStream("KouIcon.ico"))
                {
                    if (stream == null) return null;
                    using (System.Drawing.Icon icon = new System.Drawing.Icon(stream, 96, 96))
                    {
                        Bitmap bitmap = icon.ToBitmap();
                        // The source icon has an opaque black square behind the Perseus mark;
                        // make near-black pixels transparent so it blends into the dark card.
                        for (int y = 0; y < bitmap.Height; y++)
                        {
                            for (int x = 0; x < bitmap.Width; x++)
                            {
                                Color c = bitmap.GetPixel(x, y);
                                if (c.R < 16 && c.G < 16 && c.B < 16)
                                {
                                    bitmap.SetPixel(x, y, Color.FromArgb(0, 0, 0, 0));
                                }
                            }
                        }
                        return bitmap;
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private static GraphicsPath RoundedPath(RectangleF rect, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2f;
            path.AddArc(rect.X, rect.Y, d, d, 180f, 90f);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270f, 90f);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0f, 90f);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            int width = ClientSize.Width;
            int height = ClientSize.Height;

            using (GraphicsPath border = RoundedPath(new RectangleF(0.5f, 0.5f, width - 1f, height - 1f), 18f))
            using (Pen borderPen = new Pen(Color.FromArgb(58, 50, 43), 1f))
            {
                g.DrawPath(borderPen, border);
            }

            if (logo != null)
            {
                g.DrawImage(logo, new RectangleF(44f, 40f, 78f, 78f));
            }

            using (SolidBrush titleBrush = new SolidBrush(Color.FromArgb(242, 233, 220)))
            using (SolidBrush mutedBrush = new SolidBrush(Color.FromArgb(156, 139, 123)))
            using (SolidBrush statusBrush = new SolidBrush(Color.FromArgb(226, 211, 195)))
            {
                g.DrawString("Kou", titleFont, titleBrush, 136f, 34f);
                string subtitle = version.Length > 0
                    ? string.Format(L("Installing version {0}", "Instalando la versión {0}"), version)
                    : L("Installing", "Instalando");
                g.DrawString(subtitle, subtitleFont, mutedBrush, 139f, 91f);
                g.DrawString(statusText, statusFont, statusBrush, 44f, 208f);
            }

            RectangleF track = new RectangleF(44f, 246f, width - 88f, 6f);
            using (GraphicsPath trackPath = RoundedPath(track, 3f))
            using (SolidBrush trackBrush = new SolidBrush(Color.FromArgb(48, 42, 36)))
            {
                g.FillPath(trackBrush, trackPath);
                float knobWidth = Math.Max(72f, track.Width * 0.26f);
                float travel = track.Width - knobWidth;
                float t = (float)(0.5 - 0.5 * Math.Cos(phase * Math.PI * 2.0));
                RectangleF knob = new RectangleF(track.X + t * travel, track.Y, knobWidth, track.Height);
                g.SetClip(trackPath);
                using (GraphicsPath knobPath = RoundedPath(knob, 3f))
                using (LinearGradientBrush knobBrush = new LinearGradientBrush(knob, Color.FromArgb(236, 163, 126), Color.FromArgb(208, 118, 81), 0f))
                {
                    g.FillPath(knobBrush, knobPath);
                }
                g.ResetClip();
            }
        }

        private async Task WaitForParentAsync()
        {
            try
            {
                using (Process parent = Process.GetProcessById(parentPid))
                {
                    await Task.Run(delegate { parent.WaitForExit(); });
                }
            }
            catch (ArgumentException)
            {
                // The installer already finished before the splash appeared.
            }
            catch (InvalidOperationException)
            {
                // The parent process exited while it was being inspected.
            }
            await Task.Delay(180);
            Finish();
        }

        private void Finish()
        {
            installing = false;
            timer.Stop();
            Close();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Dispose();
                titleFont.Dispose();
                subtitleFont.Dispose();
                statusFont.Dispose();
                if (logo != null) logo.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
