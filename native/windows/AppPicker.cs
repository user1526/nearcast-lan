using System;
using System.Drawing;
using System.Windows.Forms;

namespace Nearcast {
    sealed class AppPicker : Form {
        readonly ListBox apps = new ListBox { Dock = DockStyle.Fill, IntegralHeight = false, HorizontalScrollbar = true };
        readonly Label status = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft };
        readonly Button confirm = new Button { AutoSize = true, Enabled = false, DialogResult = DialogResult.OK };
        internal AppChoice Selection => apps.SelectedItem as AppChoice;
        internal AppPicker(string origin, bool sync) {
            Text = "邻享  ·  选择 Windows 应用声音";
            StartPosition = FormStartPosition.CenterParent;
            MaximizeBox = MinimizeBox = ShowInTaskbar = false;
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Microsoft YaHei UI", 10);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            ClientSize = new Size(586, 460);
            BackColor = Color.FromArgb(246, 248, 247);
            var content = new TableLayoutPanel {
                Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 6, Padding = new Padding(18, 12, 18, 12)
            };
            foreach (var height in new[] { 34, 56, 0, 36, 80, 46 }) content.RowStyles.Add(height == 0
                ? new RowStyle(SizeType.Percent, 100) : new RowStyle(SizeType.Absolute, height));
            content.Controls.Add(new Label { Text = "共享到  " + origin, Dock = DockStyle.Fill, AutoEllipsis = true,
                TextAlign = ContentAlignment.MiddleLeft, ForeColor = Color.FromArgb(14, 93, 75) });
            content.Controls.Add(new Label { Dock = DockStyle.Fill,
                Text = "请选择正在播放的应用。房间成员可收听该进程及其子进程的全部声音，可能包含其他标签页和通知。请确认你有权分享。" });
            content.Controls.Add(apps);
            content.Controls.Add(status);
            content.Controls.Add(new Label { Dock = DockStyle.Fill, Text = sync
                ? "本机同播开始后，邻享会临时把所选应用在 Windows 音量合成器里的音量降至接近无声，并在结束时恢复。请在邻享调音，不要手动静音或更换音源输出。"
                : "此次只分享声音，原应用继续出声。若要在本机同时收听，请将原应用输出到另一台物理静音的设备，或重新选择同步模式。" });
            var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
            var cancel = new Button { Text = "取消", AutoSize = true, DialogResult = DialogResult.Cancel };
            var refresh = new Button { Text = "刷新列表", AutoSize = true };
            confirm.Text = sync ? "降低原声并同播" : "分享应用声音";
            buttons.Controls.AddRange(new Control[] { confirm, cancel, refresh });
            content.Controls.Add(buttons);
            Controls.Add(content);
            CancelButton = cancel;
            apps.SelectedIndexChanged += (s, e) => confirm.Enabled = Selection != null;
            refresh.Click += (s, e) => LoadApps();
            Shown += (s, e) => LoadApps();
        }
        void LoadApps() {
            apps.Items.Clear();
            confirm.Enabled = false;
            try {
                foreach (var choice in AppSession.List()) apps.Items.Add(choice);
                status.Text = apps.Items.Count == 0 ? "请先让播放器出声，再刷新列表。" : "仅显示使用单一独立音频会话的应用。";
            } catch (Exception) { status.Text = "无法读取音频会话。请检查 Windows 音频服务后刷新。"; }
        }
    }
}
