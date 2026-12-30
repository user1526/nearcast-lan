package lan.nearcast;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.*;

/** System widgets keep font scaling, TalkBack semantics and native focus behavior. */
final class SenderForm {
    static final int INK=0xff19392f, GREEN=0xff11614d, GRAY=0xff506963, MINT=0xffe3f2eb;
    static final int WHOLE=1101, WINDOW=1102, AUDIO=1103, SILENT=1201, SEPARATE=1202, MIX=1203;
    final Activity activity;
    private final RoomUi ui;
    final SenderCodePad keypad;
    final ScrollView scroll;
    final LinearLayout body, cropBox, sourceBox;
    final EditText address, code, name;
    final TextView status, selected, instruction, disabled;
    final RadioGroup mode, sound;
    final RadioButton silent, mixed;
    final CheckBox crop;
    final Button start, stop, choose;
    final Button forgetSender;
    final Spinner memory;
    final MonitorControls monitor;
    final SeekBar[] sides = new SeekBar[4];

    SenderForm(Activity activity) {
        this.activity = activity;
        ui = new RoomUi(activity);
        scroll = new ScrollView(activity);
        scroll.setBackgroundColor(RoomUi.SURFACE);
        if (Build.VERSION.SDK_INT >= 29) scroll.setForceDarkAllowed(false);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        if (Build.VERSION.SDK_INT >= 35) {
            scroll.setOnApplyWindowInsetsListener((v,insets) -> {
                android.graphics.Insets area = insets.getInsets(WindowInsets.Type.systemBars() |
                    WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(area.left,area.top,area.right,area.bottom);
                return insets;
            });
        }
        body = column();
        body.setPadding(dp(18),dp(18),dp(18),dp(30));
        scroll.addView(body);
        text(body,"邻享    /    NEARCAST",13,GREEN,true,0);
        boolean television = "lan.nearcast.tv".equals(activity.getPackageName());
        text(body,television ? "分享这台电视" : "分享这台手机",27,INK,true,4);
        status = text(body,"等待连接",15,GREEN,true,12);
        status.setBackground(shape(MINT));
        status.setPadding(dp(14),dp(11),dp(14),dp(11));
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        stop = action(body,"停止共享",0xffa23a33,Color.WHITE);
        stop.setVisibility(View.GONE);
        monitor = new MonitorControls(activity, card("本机同步"));

        LinearLayout pair = card("连接房间");
        address = input(pair,"房间地址","https://192.168.1.20:4777",InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI,80);
        String sender = television ? "电视发送端" : "Android 手机";
        name = input(pair,"设备名称",sender,InputType.TYPE_CLASS_TEXT,24);
        name.setText(sender);
        code = input(pair,"主机配对码","6 位数字",InputType.TYPE_CLASS_NUMBER|InputType.TYPE_NUMBER_VARIATION_PASSWORD,6);
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setSaveEnabled(false);
        keypad = television && Build.VERSION.SDK_INT >= 29 ? new SenderCodePad(activity, code) : null;
        text(pair,(television ? "按确定打开数字盘。" : "") +
            "新版 HTTPS 房间可留空沿用已记住的授权。首次配对请填写 6 位码并选择记住时长。",13,GRAY,false,8);
        memory = new Spinner(activity);
        memory.setContentDescription("发送端记住时长");
        memory.setAdapter(ui.choices(new String[]{"仅本次配对","记住发送端 30 天","永久记住发送端"}));
        memory.setMinimumHeight(dp(46));
        ui.focusFrame(memory);
        add(pair,memory,8);
        forgetSender = action(pair,"取消记住发送端",MINT,GREEN);
        text(pair,"仅在私人设备上选择永久。取消只撤销独立发送授权，房间授权请在连接设置中取消。",13,GRAY,false,6);
        address.setSaveEnabled(false);
        LinearLayout display = card("分享范围");
        mode = group(display);
        option(mode,WHOLE,"整个屏幕");
        if (Build.VERSION.SDK_INT >= 34) option(mode,WINDOW,"由系统选择单个应用");
        option(mode,AUDIO,"只传声音，不发送画面");
        instruction = text(display,"",13,GRAY,false,6);
        crop = new CheckBox(activity);
        crop.setText("裁掉画面边缘");
        crop.setTextColor(INK);
        crop.setMinHeight(dp(46));
        ui.focusFrame(crop);
        add(display,crop,6);
        cropBox=column();
        add(display,cropBox,4);
        String[] labels = {"左边","顶部","右边","底部"};
        for (int i=0;i<4;i++) {
            String label = labels[i];
            SeekBar slider = sides[i] = new SeekBar(activity);
            TextView description = text(cropBox,label,13,GRAY,false,6);
            slider.setContentDescription(label+"裁剪比例");
            slider.setMinHeight(dp(36));
            slider.setMax(40);
            ui.focusFrame(slider);
            slider.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
                @Override public void onProgressChanged(SeekBar bar,int value,boolean fromUser) {
                    description.setText(label+"  "+value+"%");
                }
                @Override public void onStartTrackingTouch(SeekBar bar) {}
                @Override public void onStopTrackingTouch(SeekBar bar) {}
            });
            slider.setProgress(i==1?12:i==3?6:0);
            description.setText(label+"  "+slider.getProgress()+"%");
            add(cropBox,slider,0);
        }
        text(cropBox,"画面在本机裁剪，横竖屏切换后仍按比例生效。裁剪不能识别弹窗，请开启勿扰模式。",13,GRAY,false,4);

        LinearLayout sounds = card("应用声音");
        sound = group(sounds);
        silent=option(sound,SILENT,"不发送声音");
        option(sound,SEPARATE,"按应用分开分享");
        mixed=option(sound,MIX,"所有允许录制的播放声音");
        disabled = text(sounds,"",13,GRAY,false,6);
        sourceBox=column();
        add(sounds,sourceBox,4);
        selected = text(sourceBox,"尚未选择应用",14,GREEN,true,6);
        choose=action(sourceBox,"选择应用 · 最多 3 个",MINT,GREEN);
        text(sourceBox,"按 UID 筛选，同一 UID 的应用无法再分开。只有应用名称与选中的声音发送给房间，完整应用清单留在本机。",13,GRAY,false,6);
        text(body,"仅填写内网 IP 时默认连接 HTTPS 4777 端口。共享内容对同网已配对设备可用。授权后可在通知栏或本页随时停止。",13,GRAY,false,16);
        start=action(body,"连接并请求系统授权",GREEN,Color.WHITE);
        mode.setOnCheckedChangeListener((g,id)->update());
        sound.setOnCheckedChangeListener((g,id)->update());
        crop.setOnCheckedChangeListener((v,on)->update());
        mode.check(WHOLE);
        sound.check(SILENT);
        update();
    }

    void lockInputs(boolean locked) {
        for (int i=0;i<body.getChildCount();i++) {
            View child=body.getChildAt(i);
            if(child instanceof LinearLayout && child != monitor.card) enableTree(child,!locked);
        }
        if(!locked) update();
    }
    private void enableTree(View view,boolean enabled){
        view.setEnabled(enabled);
        if (view instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)view;
            for(int i=0;i<group.getChildCount();i++) enableTree(group.getChildAt(i),enabled);
        }
    }
    void update() {
        int type = mode.getCheckedRadioButtonId();
        boolean onlyAudio = type == AUDIO;
        boolean single = type == WINDOW;
        instruction.setText(onlyAudio ?
            "Android 仍会请求录制授权，此模式不发送画面。锁屏可能结束授权，届时需手动重新开始。":
            single?"请在系统授权面板明确选定一个应用。若只有全屏选项，请取消。声音权限单独选择，不会自动跟随窗口。":
            "会显示其他应用与通知。邻享的房间页会被遮挡，锁屏即停止画面分享。");
        crop.setVisibility(onlyAudio?View.GONE:View.VISIBLE);
        cropBox.setVisibility(!onlyAudio && crop.isChecked()?View.VISIBLE:View.GONE);
        silent.setEnabled(!onlyAudio);
        mixed.setEnabled(!single);
        if (onlyAudio && sound.getCheckedRadioButtonId()==SILENT) sound.check(SEPARATE);
        if (single && sound.getCheckedRadioButtonId()==MIX) sound.check(SILENT);
        sourceBox.setVisibility(sound.getCheckedRadioButtonId()==SEPARATE?View.VISIBLE:View.GONE);
        disabled.setText(sound.getCheckedRadioButtonId()==SILENT ?
            "不申请录音权限。":"系统需要录音权限。仅采集允许录制的媒体或游戏声音，不使用麦克风。"
            + "请保留源应用音量。来源静音或不允许采集时，邻享可能收不到声音，也无法单独消除原声。"
            + "要只听同步声，可先停止原播放器，把可读取的音乐文件加入房间播放列表。影片文件请用「邻享观影」。");
    }

    int[] insets() {
        int[] result = new int[4];
        if (crop.isChecked()) for (int i=0;i<4;i++) result[i]=sides[i].getProgress();
        return result;
    }
    private int dp(int size) {return Math.round(size*activity.getResources().getDisplayMetrics().density);}
    private GradientDrawable shape(int color) {
        GradientDrawable value = new GradientDrawable();
        value.setColor(color);
        value.setCornerRadius(dp(15));
        return value;
    }
    private void add(LinearLayout parent,View view,int top) {
        LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin=dp(top);
        parent.addView(view,params);
    }
    private LinearLayout column(){
        LinearLayout column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        return column;
    }
    private LinearLayout card(String heading) {
        LinearLayout card=column();
        card.setBackground(shape(Color.WHITE));
        card.setPadding(dp(17),dp(17),dp(17),dp(17));
        add(body,card,14);
        TextView title=text(card,heading,18,INK,true,0);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        return card;
    }
    private TextView text(LinearLayout parent,String label,int sp,int color,boolean bold,int margin) {
        TextView view=new TextView(activity);
        view.setText(label);
        view.setTextSize(sp);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT,Typeface.BOLD);
        view.setLineSpacing(0,1.13f);
        add(parent,view,margin);
        return view;
    }
    private EditText input(LinearLayout parent,String label,String hint,int type,int limit) {
        TextView title=text(parent,label,13,GRAY,false,11);
        EditText view=new EditText(activity);
        view.setId(View.generateViewId());
        title.setLabelFor(view.getId());
        view.setInputType(type);
        view.setTextColor(INK);
        view.setHintTextColor(0xff75877e);
        view.setSingleLine(true);
        view.setTextSize(16);
        view.setHint(hint);
        view.setMinHeight(dp(48));
        view.setFilters(new InputFilter[]{new InputFilter.LengthFilter(limit)});
        ui.focusFrame(view);
        add(parent,view,0);
        return view;
    }
    private RadioGroup group(LinearLayout parent) {
        RadioGroup group=new RadioGroup(activity);
        group.setOrientation(LinearLayout.VERTICAL);
        add(parent,group,6);
        return group;
    }
    private RadioButton option(RadioGroup group,int key,String label) {
        RadioButton choice=new RadioButton(activity);
        choice.setId(key);
        choice.setText(label);
        choice.setMinHeight(dp(46));
        choice.setTextColor(INK);
        choice.setTextSize(15);
        ui.focusFrame(choice);
        group.addView(choice);
        return choice;
    }
    private Button action(LinearLayout parent,String label,int color,int foreground) {
        Button button=new Button(activity);
        button.setText(label);
        button.setTextColor(foreground);
        button.setTextSize(16);
        button.setGravity(Gravity.CENTER);
        button.setMinHeight(dp(50));
        button.setBackground(ui.interactive(color,15));
        add(parent,button,12);
        return button;
    }
}
