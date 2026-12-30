package lan.nearcast;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.media.AudioManager;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.Toast;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int ACCESS = 710, CAPTURE = 711;
    private final LinkedHashMap<Integer,String> selected = new LinkedHashMap<>();
    private final Map<Integer,String> chosenPackages = new HashMap<>();
    private SenderForm form;
    private Intent pending;
    private final ExecutorService preflight = Executors.newSingleThreadExecutor();
    private RoomCheck checking;
    private RoomHttp checkingRoom;
    private AlertDialog httpConfirmation;
    private int captureMode;
    private final BroadcastReceiver progress = new BroadcastReceiver() {
        @Override public void onReceive(Context context,Intent event) {
            if (ProjectionService.MONITOR_STATUS.equals(event.getAction()))
                form.monitor.show(ProjectionService.monitorState);
            else displayStatus();
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        if (Build.VERSION.SDK_INT < 29) {
            Toast.makeText(this,"分享屏幕与应用声音需要 Android 10 或更新版本",Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        // Do not include the pairing code and control panel in screen captures or the task switcher.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        form=new SenderForm(this);
        setContentView(form.scroll);
        form.choose.setOnClickListener(v -> selectApplications());
        form.start.setOnClickListener(v -> start());
        form.forgetSender.setOnClickListener(v -> confirmForget());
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
                form.memory.setSelection((int)previous[13]);
                if ((boolean)previous[12] && pending!=null) confirmHttp();
            }
        }
    }

    @Override public Object onRetainNonConfigurationInstance() {
        if (form == null) return null;
        int[] margins=new int[4];
        for(int i=0;i<4;i++)margins[i]=form.sides[i].getProgress();
        return new Object[]{checking==null ? pending : null,captureMode,form.address.getText().toString(),form.name.getText().toString(),
            form.code.getText().toString(),selected.keySet().stream().mapToInt(Integer::intValue).toArray(),
            selected.values().toArray(new String[0]),form.mode.getCheckedRadioButtonId(),
            form.sound.getCheckedRadioButtonId(),form.crop.isChecked(),margins,
            selected.keySet().stream().map(chosenPackages::get).toArray(String[]::new),httpConfirmation!=null,
            form.memory.getSelectedItemPosition()};
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (form!=null && pending==null && !ProjectionService.running) applyLink(intent);
    }

    private void applyLink(Intent intent) {
        if (!Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data=intent.getData();
        if (data == null) return;
        try {
            RoomAddress.Invite link = new RoomAddress.Invite(data.toString());
            form.address.setText(link.address);
            form.code.setText("");
            form.memory.setSelection(0);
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
        if (form == null) return;
        ProjectionService.senderVisible = true;
        IntentFilter filter=new IntentFilter(ProjectionService.STATUS);
        filter.addAction(ProjectionService.MONITOR_STATUS);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(progress,filter,Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(progress,filter);
        displayStatus();
    }
    @Override public void onBackPressed() {
        if (checking!=null) { stopPending(""); return; }
        super.onBackPressed();
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        int key=event.getKeyCode();
        if (key==KeyEvent.KEYCODE_BUTTON_B || key==KeyEvent.KEYCODE_ESCAPE) {
            if (event.getAction()==KeyEvent.ACTION_UP && !event.isCanceled()) onBackPressed();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override protected void onStop() {
        if (checking!=null) stopPending("");
        if (form != null) {
            ProjectionService.senderVisible = false;
            unregisterReceiver(progress);
            if (form.keypad!=null) form.keypad.dismiss();
            form.monitor.detach();
        }
        super.onStop();
    }
    @Override protected void onDestroy() {
        if (httpConfirmation!=null) httpConfirmation.dismiss();
        endCheck();
        preflight.shutdownNow();
        super.onDestroy();
    }

    private void displayStatus() {
        boolean running=ProjectionService.running;
        String message = httpConfirmation!=null ? "请核对明文发送地址" :
            checking!=null ? "正在核对房间信息，返回可取消" :
            pending!=null ? "请在系统面板确认" : ProjectionService.message;
        if (running && message.startsWith("正在共享画面")) {
            message += "\n控制页和房间页已从投屏隐藏。请切换到要展示的应用。";
        }
        form.status.setText(message);
        form.lockInputs(running||pending!=null);
        form.monitor.show(running ? ProjectionService.monitorState : null);
        boolean justStarted = running && form.stop.getVisibility() != View.VISIBLE;
        form.stop.setVisibility(running?View.VISIBLE:View.GONE);
        form.start.setEnabled(!running && pending==null);
        form.start.setText(running?"正在共享 · 停止后可修改":"连接并请求系统授权");
        form.start.setAlpha(form.start.isEnabled()?1f:.65f);
        if (justStarted) form.scroll.smoothScrollTo(0,0);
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
        List<ResolveInfo> apps=new ArrayList<>(pm.queryIntentActivities(query,0));
        if (pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK)) {
            Intent tv=new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LEANBACK_LAUNCHER);
            apps.addAll(pm.queryIntentActivities(tv,0));
        }
        apps.sort(new ResolveInfo.DisplayNameComparator(pm));
        Set<String> seen = new HashSet<>();
        Map<Integer,String> labels=new LinkedHashMap<>();
        Map<Integer,String> packages=new LinkedHashMap<>();
        for (ResolveInfo app:apps) {
            if (app.activityInfo==null || app.activityInfo.applicationInfo==null) continue;
            int uid=app.activityInfo.applicationInfo.uid;
            if (uid==Process.myUid() || uid<=0) continue;
            String packageName=app.activityInfo.packageName;
            if (!seen.add(packageName)) continue;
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
                form.name.getText().toString(),captureMode!=SenderForm.AUDIO,form.insets(),uids,tracks,true);
            int period = spec.code.isEmpty() ? 0 : form.memory.getSelectedItemPosition();
            if (period!=0 && !spec.address.startsWith("https://"))
                throw new IllegalArgumentException("记住发送端需要新版 HTTPS 房间");
            form.address.setText(spec.address);
            pending=new Intent(this,ProjectionService.class)
                .putExtra("memory",period)
                .putExtra("address",spec.address).putExtra("code",spec.code).putExtra("name",spec.name)
                .putExtra("screen",spec.screen).putExtra("insets",spec.insets)
                .putExtra("window",captureMode==SenderForm.WINDOW)
                .putExtra("uids",uids).putExtra("tracks",tracks);
            if (spec.address.startsWith("http://")) confirmHttp();
            else verifyHost(spec.address);
        } catch (IllegalArgumentException error) { stopPending(error.getMessage()); }
        catch (RuntimeException failure) { stopPending("请确认系统支持屏幕共享及播放采集"); }
    }

    // Confirm the normalized, immutable target before asking for any Android permissions.
    private void confirmForget() {
        if (pending!=null || ProjectionService.running) return;
        try {
            String address = RoomAddress.normalize(form.address.getText().toString());
            if (!address.startsWith("https://")) { notice("仅 HTTPS 房间可记住发送端"); return; }
            new AlertDialog.Builder(this).setTitle("撤销独立发送授权？")
                .setMessage(address+"\n\n撤销后，仍可使用已记住的房间授权。房间授权可在连接设置中取消。")
                .setOnKeyListener(RoomUi::cancelKey)
                .setNegativeButton("取消",null).setPositiveButton("撤销",(dialog,which)->{
                    if (pending!=null || ProjectionService.running || isFinishing() || isDestroyed()) return;
                    pending=new Intent(this,ProjectionService.class).putExtra("forgetSender",true);
                    verifyHost(address);
                }).show();
        } catch (IllegalArgumentException error) { notice(error.getMessage()); }
    }

    private void prepareAuthorization(RoomHttp target,RoomTrust trust) {
        final boolean forget = pending.getBooleanExtra("forgetSender",false);
        final boolean restore = !forget && "".equals(pending.getStringExtra("code"));
        final int period = pending.getIntExtra("memory",0);
        if ((trust==null || !target.nativeSync) && (restore || forget || period!=0)) {
            stopPending("此主机需要输入 6 位配对码，并选择仅本次配对");return;
        }
        if (period!=0 && !target.canPersist) {
            stopPending("主机未启用持久授权，请选仅本次配对");return;
        }
        if (!restore && !forget) { endCheck(); requestAccess(); return; }
        preflight.execute(()->{
            String error=null;
            boolean useReceiver=false;
            try {
                byte[] leaf = target.verifiedLeaf();
                DeviceCookie saved=trust.sender(leaf);
                String secret=saved.header("/api/device");
                if (forget) {
                    if (secret==null) error="此房间没有独立的发送授权";
                    else {
                        okhttp3.Request request=new okhttp3.Request.Builder().url(target.origin+"/api/device")
                            .header("User-Agent","NearcastAndroid")
                            .header("Origin",target.origin).header("X-Nearcast","1")
                            .header("Cookie",secret).delete().build();
                        try(okhttp3.Response response=target.pinnedClient().newCall(request).execute()) {
                            if (response.code()!=204) throw new java.io.IOException();
                            saved.forgetIfUnchanged(secret);
                            error="已取消记住发送端，房间授权未改变";
                        }
                    }
                } else {
                    boolean known=secret!=null && stillRemembered(target,saved,secret);
                    if (!known) {
                        DeviceCookie receiver=trust.rememberedRoom(leaf);
                        String roomSecret=receiver.header("/api/device");
                        useReceiver=roomSecret!=null && stillRemembered(target,receiver,roomSecret);
                        if (!useReceiver) error="请在发送端输入 6 位配对码，或先在房间里记住设备";
                    }
                }
            } catch (java.io.IOException | RuntimeException failure) {
                error=forget?"未能撤销发送授权，请检查房间和本机安全存储":"无法验证设备授权，请检查房间和本机安全存储";
            }
            final String result=error;
            final boolean receiver=useReceiver;
            runOnUiThread(()->{
                if (pending==null || checkingRoom!=target || isFinishing() || isDestroyed()) return;
                if (result!=null || forget) { stopPending(result); return; }
                pending.putExtra("receiverAuth",receiver);
                endCheck();
                requestAccess();
            });
        });
    }

    private boolean stillRemembered(RoomHttp target, DeviceCookie device, String secret) throws java.io.IOException {
        okhttp3.Request request=new okhttp3.Request.Builder().url(target.origin+"/api/info")
            .header("User-Agent","NearcastAndroid")
            .header("Origin",target.origin).header("X-Nearcast","1").header("Cookie",secret).build();
        try(okhttp3.Response response=target.pinnedClient().newCall(request).execute()) {
            if (response.code()!=200) throw new java.io.IOException();
            org.json.JSONObject info = new org.json.JSONObject(response.peekBody(16384).string());
            if (!RoomHttp.compatible(target.origin,info)) throw new java.io.IOException();
            if (info.optBoolean("remembered")) return true;
            device.forgetIfUnchanged(secret);
            return false;
        } catch (org.json.JSONException failure) { throw new java.io.IOException(failure); }
    }

    private void verifyHost(String origin) {
        RoomHttp target = new RoomHttp(origin);
        checkingRoom = target;
        checking = new RoomCheck(this, preflight, target, new RoomCheck.Events() {
            @Override public void ready(RoomTrust trust, boolean migrate) {
                if (pending==null || checkingRoom!=target) return;
                if (trust!=null) pending.putExtra("roomLeaf", target.verifiedLeaf());
                pending.putExtra("nativeSync", target.nativeSync);
                prepareAuthorization(target,trust);
            }
            @Override public void failed(String error) {
                if (checkingRoom==target) stopPending(error);
            }
        });
        displayStatus();
        form.scroll.smoothScrollTo(0,0);
        checking.start();
    }

    private void endCheck() {
        if (checking!=null) checking.close();
        checking=null;
        if (checkingRoom!=null) checkingRoom.close();
        checkingRoom=null;
    }

    private void confirmHttp() {
        if (httpConfirmation!=null || pending==null) return;
        httpConfirmation=new AlertDialog.Builder(this).setTitle("确认明文发送？")
            .setMessage("目标房间\n"+pending.getStringExtra("address")+
                "\n\nHTTP 未加密。同网设备可能读取或篡改配对码、共享画面和应用声音。请核对地址，仅在可信网络中继续。")
            .setNegativeButton("取消",(dialog,which) -> cancelHttp())
            .setOnKeyListener(RoomUi::cancelKey)
            .setOnCancelListener(dialog -> cancelHttp())
            .setPositiveButton("继续授权",(dialog,which) -> {
                if (httpConfirmation!=dialog || pending==null || isFinishing() || isDestroyed()) return;
                httpConfirmation=null;
                // Probe capabilities only after the cleartext warning. No pairing code or cookie is sent.
                verifyHost(pending.getStringExtra("address"));
            }).create();
        httpConfirmation.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        displayStatus();
        httpConfirmation.show();
        httpConfirmation.getButton(AlertDialog.BUTTON_NEGATIVE).requestFocus();
    }

    private void cancelHttp() {
        httpConfirmation=null;
        pending=null;
        displayStatus();
    }

    private void requestAccess() {
        if (pending==null || httpConfirmation!=null || checking!=null) return;
        if (ProjectionService.running) { pending=null; displayStatus(); return; }
        try {
            displayStatus();
            ArrayList<String> required=new ArrayList<>();
            if(pending.getIntArrayExtra("uids").length>0 &&
                checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED)
                required.add(Manifest.permission.RECORD_AUDIO);
            if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED &&
                    !getPreferences(MODE_PRIVATE).getBoolean("askedNotification",false)) {
                getPreferences(MODE_PRIVATE).edit().putBoolean("askedNotification",true).apply();
                required.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            if(required.isEmpty()) askProjection();
            else requestPermissions(required.toArray(new String[0]),ACCESS);
        } catch (RuntimeException failure) { stopPending("请确认系统支持屏幕共享及播放采集"); }
    }

    private void stopPending(String text) {
        endCheck();
        if (httpConfirmation!=null) httpConfirmation.dismiss();
        httpConfirmation=null;
        pending=null;
        displayStatus();
        if (text!=null && !text.isEmpty()) notice(text);
    }

    @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results) {
        super.onRequestPermissionsResult(request,permissions,results);
        if(request!=ACCESS || pending==null || httpConfirmation!=null || checking!=null) return;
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
        if(request!=CAPTURE || pending==null || httpConfirmation!=null || checking!=null) return;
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
