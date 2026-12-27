package lan.nearcast;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.view.View;
import android.view.WindowManager;
import android.widget.Toast;
import java.util.*;

public final class MainActivity extends Activity {
    private static final int ACCESS = 710, CAPTURE = 711;
    private final LinkedHashMap<Integer,String> selected = new LinkedHashMap<>();
    private final Map<Integer,String> chosenPackages = new HashMap<>();
    private SenderForm form;
    private Intent pending;
    private int captureMode;
    private final BroadcastReceiver progress = new BroadcastReceiver() {
        @Override public void onReceive(Context context,Intent event) { displayStatus(); }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        // Do not include the pairing code and control panel in screen captures or the task switcher.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        form=new SenderForm(this);
        setContentView(form.scroll);
        form.choose.setOnClickListener(v -> selectApplications());
        form.start.setOnClickListener(v -> start());
        form.stop.setOnClickListener(v -> startService(new Intent(this,ProjectionService.class)
            .setAction(ProjectionService.STOP)));
        if (state==null) applyLink(getIntent());
        else {
            Object[] previous=(Object[])getLastNonConfigurationInstance();
            if (previous!=null) {
                pending=(Intent)previous[0];
                captureMode=(int)previous[1];
                form.address.setText((String)previous[2]);
                form.name.setText((String)previous[3]);
                form.code.setText((String)previous[4]);
                int[] uids=(int[])previous[5];
                String[] names=(String[])previous[6];
                for(int i=0;i<uids.length;i++) selected.put(uids[i],names[i]);
                String[] origins=(String[])previous[11];
                for(int i=0;i<uids.length;i++) chosenPackages.put(uids[i],origins[i]);
                showSelected();
                form.mode.check((int)previous[7]);
                form.sound.check((int)previous[8]);
                form.crop.setChecked((boolean)previous[9]);
                int[] margins=(int[])previous[10];
                for(int i=0;i<4;i++) form.sides[i].setProgress(margins[i]);
            }
        }
    }

    @Override public Object onRetainNonConfigurationInstance() {
        int[] margins=new int[4];
        for(int i=0;i<4;i++)margins[i]=form.sides[i].getProgress();
        return new Object[]{pending,captureMode,form.address.getText().toString(),form.name.getText().toString(),
            form.code.getText().toString(),selected.keySet().stream().mapToInt(Integer::intValue).toArray(),
            selected.values().toArray(new String[0]),form.mode.getCheckedRadioButtonId(),
            form.sound.getCheckedRadioButtonId(),form.crop.isChecked(),margins,selected.keySet().stream().map(chosenPackages::get).toArray(String[]::new)};
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (pending==null && !ProjectionService.running) applyLink(intent);
    }

    private void applyLink(Intent intent) {
        if (!Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data=intent.getData();
        if (data == null) return;
        try {
            RoomAddress.Invite link = new RoomAddress.Invite(data.toString());
            form.address.setText(link.address);
            form.code.setText("");
            selected.clear();
            chosenPackages.clear();
            showSelected();
            form.mode.check(SenderForm.WHOLE);
            form.sound.check(SenderForm.SILENT);
            if (link.audio) form.mode.check(SenderForm.AUDIO);
            form.scroll.scrollTo(0,0);
        } catch (IllegalArgumentException error) { notice(error.getMessage()); }
    }

    @Override protected void onStart() {
        super.onStart();
        IntentFilter filter=new IntentFilter(ProjectionService.STATUS);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(progress,filter,Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(progress,filter);
        displayStatus();
    }
    @Override protected void onStop() { unregisterReceiver(progress); super.onStop(); }

    private void displayStatus() {
        boolean running=ProjectionService.running;
        String message = pending != null ? "请在系统面板确认" : ProjectionService.message;
        if (running && message.startsWith("正在共享画面")) {
            message += "\n控制页已隐藏。请切换到要展示的应用。";
        }
        form.status.setText(message);
        form.lockInputs(running||pending!=null);
        form.stop.setVisibility(running?View.VISIBLE:View.GONE);
        form.start.setEnabled(!running && pending==null);
        form.start.setText(running?"正在共享 · 停止后可修改":"连接并请求系统授权");
        form.start.setAlpha(form.start.isEnabled()?1f:.65f);
        if (running) form.scroll.smoothScrollTo(0,0);
    }

    private void notice(String text) {
        Toast.makeText(this,text,Toast.LENGTH_LONG).show();
        form.status.setText(text);
        form.scroll.smoothScrollTo(0,0);
    }

    private void showSelected() {
        form.selected.setText(selected.isEmpty()?"尚未选择应用":String.join("、",selected.values()));
    }

    private void selectApplications() {
        // Query only launchable packages in this user profile. No QUERY_ALL_PACKAGES.
        PackageManager pm=getPackageManager();
        Intent query=new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> apps=pm.queryIntentActivities(query,0);
        apps.sort(new ResolveInfo.DisplayNameComparator(pm));
        Map<Integer,String> labels=new LinkedHashMap<>();
        Map<Integer,String> packages=new LinkedHashMap<>();
        for (ResolveInfo app:apps) {
            if (app.activityInfo==null || app.activityInfo.applicationInfo==null) continue;
            int uid=app.activityInfo.applicationInfo.uid;
            if (uid==Process.myUid() || uid<=0) continue;
            String packageName=app.activityInfo.packageName;
            if (labels.containsKey(uid)) {
                if (!packageName.equals(packages.get(uid))) labels.put(uid,labels.get(uid)+" 等（共用 UID）");
                continue;
            }
            labels.put(uid,RoomAddress.label(app.loadLabel(pm).toString(),"应用"));
            packages.put(uid,packageName);
        }
        if (labels.isEmpty()) { notice("当前工作资料中没有可选的应用");return; }
        Integer[] keys=labels.keySet().toArray(new Integer[0]);
        boolean[] checked=new boolean[keys.length];
        String[] display=new String[keys.length];
        for(int i=0;i<keys.length;i++){
            checked[i]=selected.containsKey(keys[i]);
            display[i]=labels.get(keys[i])+"\n"+packages.get(keys[i]);
        }
        new AlertDialog.Builder(this).setTitle("选择播放声音的应用")
            .setMultiChoiceItems(display,checked,(dialog,index,enabled) -> {
                int count=0;
                for(boolean on:checked) if(on) count++;
                if(count>3){
                    checked[index]=false;
                    ((AlertDialog)dialog).getListView().setItemChecked(index,false);
                    Toast.makeText(this,"最多选择 3 个应用",Toast.LENGTH_SHORT).show();
                }
            }).setNegativeButton("取消",null).setPositiveButton("使用所选应用",(dialog,item) -> {
                selected.clear();
                chosenPackages.clear();
                for(int i=0;i<keys.length;i++) if(checked[i]) {
                    selected.put(keys[i],labels.get(keys[i]));
                    chosenPackages.put(keys[i],packages.get(keys[i]));
                }
                showSelected();
            }).show();
    }

    private boolean validSources(int[] uids) {
        for(int uid:uids) {
            if(uid==-1) continue;
            String name=chosenPackages.get(uid);
            if(name==null)return false;
            try {
                if(getPackageManager().getApplicationInfo(name,0).uid!=uid) return false;
            } catch (PackageManager.NameNotFoundException | SecurityException error) { return false; }
        }
        return true;
    }

    private void start() {
        if (pending!=null || ProjectionService.running) return;
        try {
            captureMode=form.mode.getCheckedRadioButtonId();
            int sound=form.sound.getCheckedRadioButtonId();
            if(sound==SenderForm.SEPARATE && selected.isEmpty()) {selectApplications();return;}
            if(captureMode==SenderForm.WINDOW && sound==SenderForm.MIX)
                throw new IllegalArgumentException("单应用画面请明确选择声音来源");
            int[] uids = sound==SenderForm.MIX ? new int[]{-1} : sound==SenderForm.SILENT ? new int[0] :
                selected.keySet().stream().mapToInt(Integer::intValue).toArray();
            String[] tracks = sound==SenderForm.MIX ? new String[]{"系统播放声音"} :
                sound==SenderForm.SILENT ? new String[0] : selected.values().toArray(new String[0]);
            if(!validSources(uids)) { notice("应用已发生变化，请重新选择");return; }
            ShareSpec spec=new ShareSpec(form.address.getText().toString(),form.code.getText().toString(),
                form.name.getText().toString(),captureMode!=SenderForm.AUDIO,form.insets(),uids,tracks);
            form.address.setText(spec.address);
            pending=new Intent(this,ProjectionService.class)
                .putExtra("address",spec.address).putExtra("code",spec.code).putExtra("name",spec.name)
                .putExtra("screen",spec.screen).putExtra("insets",spec.insets)
                .putExtra("uids",uids).putExtra("tracks",tracks);
            displayStatus();
            ArrayList<String> required=new ArrayList<>();
            if(uids.length>0 && checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED)
                required.add(Manifest.permission.RECORD_AUDIO);
            if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED &&
                    !getPreferences(MODE_PRIVATE).getBoolean("askedNotification",false)) {
                getPreferences(MODE_PRIVATE).edit().putBoolean("askedNotification",true).apply();
                required.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            if(required.isEmpty()) askProjection();
            else requestPermissions(required.toArray(new String[0]),ACCESS);
        } catch (IllegalArgumentException error) { stopPending(error.getMessage()); }
        catch (RuntimeException failure) { stopPending("请确认系统支持屏幕共享及播放采集"); }
    }

    private void stopPending(String text) { pending=null;displayStatus();notice(text); }

    @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results) {
        super.onRequestPermissionsResult(request,permissions,results);
        if(request!=ACCESS || pending==null) return;
        if (pending.getIntArrayExtra("uids").length>0 &&
            checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED) {
            stopPending("未授权播放采集。可取消声音后只分享画面。");
            return;
        }
        askProjection();
    }

    private void askProjection() {
        try {
            MediaProjectionManager manager=getSystemService(MediaProjectionManager.class);
            Intent system;
            if(Build.VERSION.SDK_INT>=34) {
                MediaProjectionConfig choice=captureMode==SenderForm.WINDOW ?
                    MediaProjectionConfig.createConfigForUserChoice():MediaProjectionConfig.createConfigForDefaultDisplay();
                system=manager.createScreenCaptureIntent(choice);
            } else system=manager.createScreenCaptureIntent();
            startActivityForResult(system,CAPTURE);
        } catch (RuntimeException failure) { stopPending("当前系统不允许使用录屏功能"); }
    }

    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if(request!=CAPTURE || pending==null) return;
        if(result!=RESULT_OK || data==null){stopPending("已取消，未开始传输");return;}
        try {
            if(!validSources(pending.getIntArrayExtra("uids"))) { stopPending("应用已发生变化，请重新选择");return; }
            Intent grant=pending.putExtra("grant",data);
            pending=null;
            form.code.setText("");
            form.start.setEnabled(false);
            form.status.setText("正在连接主机");
            form.scroll.smoothScrollTo(0,0);
            startForegroundService(grant);
        } catch (RuntimeException error) { stopPending("系统阻止了共享服务，请在前台重试"); }
    }
}
