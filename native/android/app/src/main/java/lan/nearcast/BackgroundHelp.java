package lan.nearcast;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.app.ApplicationExitInfo;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.widget.Toast;
import java.text.DateFormat;
import java.util.Date;

/** An on-demand, local-only snapshot. Neither settings nor exit records go to the room. */
final class BackgroundHelp {
    private BackgroundHelp() {}

    static void show(Activity owner, String status) {
        StringBuilder text = new StringBuilder(status);
        ActivityManager apps = owner.getSystemService(ActivityManager.class);
        PowerManager power = owner.getSystemService(PowerManager.class);
        try {
            if (Build.VERSION.SDK_INT >= 28 && apps != null && apps.isBackgroundRestricted())
                text.append("\n\n系统已限制邻享的后台活动。");
            if (power != null) {
                text.append("\n\n").append(power.isIgnoringBatteryOptimizations(owner.getPackageName())
                    ? "系统已将邻享列为电池优化例外。" : "系统会对邻享进行电池优化。");
                if (power.isPowerSaveMode()) text.append("省电模式已开启。");
            }
            if (Build.VERSION.SDK_INT >= 33 && power != null && power.isLowPowerStandbyEnabled())
                text.append("\n\n低功耗待机已开启。息屏后系统可能限制网络和唤醒锁。");
        } catch (RuntimeException unsupported) { /* Optional on customized systems. */ }
        try {
            NotificationManager notifications = owner.getSystemService(NotificationManager.class);
            NotificationChannel channel = notifications.getNotificationChannel(RoomPlaybackService.CHANNEL);
            if (!notifications.areNotificationsEnabled() ||
                (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE))
                text.append("\n\n通知受到限制。若找不到控制按钮，可检查通知设置。");
        } catch (RuntimeException unsupported) { /* Media sessions can work without notification permission. */ }

        text.append("\n\n在房间开始收听，看到系统媒体控制后再锁屏。可以按主页键，返回连接页或划掉任务会结束收听。本机暂停最多保留十分钟。")
            .append("\n\n若息屏就断开，请确认主机仍在播放、两端仍连在同一局域网。再到「应用信息」的电池设置检查后台限制。仅在反复中断时尝试允许后台运行，这会增加耗电。")
            .append("\n\n这只适用于收听。本机放映切到后台会暂停，锁屏会结束画面分享。");
        if (Build.VERSION.SDK_INT >= 30 && apps != null) appendLastExit(text, owner, apps);
        new AlertDialog.Builder(owner, android.R.style.Theme_Material_Light_Dialog_Alert)
            .setTitle("后台收听检查")
            .setMessage(text)
            .setNeutralButton("通知设置", (dialog, which) -> open(owner, true))
            .setNegativeButton("应用信息", (dialog, which) -> open(owner, false))
            .setPositiveButton("知道了", null)
            .setOnKeyListener(RoomUi::cancelKey)
            .show();
    }

    private static void appendLastExit(StringBuilder text, Activity owner, ActivityManager apps) {
        try {
            String name = owner.getPackageName();
            for (ApplicationExitInfo exit : apps.getHistoricalProcessExitReasons(name, 0, 4)) {
                if (!name.equals(exit.getProcessName())) continue;
                String reason;
                switch (exit.getReason()) {
                    case ApplicationExitInfo.REASON_LOW_MEMORY: reason = "内存不足"; break;
                    case ApplicationExitInfo.REASON_USER_REQUESTED: reason = "用户操作或应用更新"; break;
                    case ApplicationExitInfo.REASON_ANR: reason = "无响应"; break;
                    case ApplicationExitInfo.REASON_CRASH:
                    case ApplicationExitInfo.REASON_CRASH_NATIVE: reason = "应用崩溃"; break;
                    case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE: reason = "资源使用过高"; break;
                    default: reason = "其他或未知原因";
                }
                text.append("\n\n系统记录的最近一次邻享进程退出\n")
                    .append(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT)
                        .format(new Date(exit.getTimestamp())))
                    .append(" · ").append(reason).append("。请核对时间，记录可能与这次中断无关。");
                break;
            }
        } catch (RuntimeException unavailable) { /* Exit history may not be available. */ }
    }

    private static void open(Activity owner, boolean notifications) {
        if (notifications) {
            try {
                owner.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, owner.getPackageName()));
                return;
            } catch (RuntimeException unavailable) { /* Fall back to the app's own settings. */ }
        }
        try {
            owner.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", owner.getPackageName(), null)));
        } catch (RuntimeException unavailable) {
            Toast.makeText(owner, "请打开系统设置，在应用列表中选择邻享。", Toast.LENGTH_LONG).show();
        }
    }
}
