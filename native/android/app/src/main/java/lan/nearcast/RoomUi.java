package lan.nearcast;

import android.content.Context;
import android.content.DialogInterface;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ArrayAdapter;
import android.widget.LinearLayout;
import android.widget.TextView;

final class RoomUi {
    static final int INK = 0xff18392f, GREEN = 0xff10624e, GRAY = 0xff4d6861, MINT = 0xffe3f2eb;
    static final int BORDER = 0xffdae6e0, SURFACE = 0xfff4f7f5, ERROR = 0xff96382d;
    static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private final Context context;

    RoomUi(Context context) { this.context = context; }

    int dp(int size) { return Math.round(size * context.getResources().getDisplayMetrics().density); }

    static boolean cancelKey(DialogInterface dialog, int key, KeyEvent event) {
        if (key != KeyEvent.KEYCODE_ESCAPE && key != KeyEvent.KEYCODE_BUTTON_B) return false;
        if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) dialog.cancel();
        return true;
    }

    // Outline the whole control without replacing the system thumb, check mark or spinner arrow.
    void focusFrame(View control) {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, outline(0x14268368));
        control.setDefaultFocusHighlightEnabled(false);
        control.setForeground(states);
    }

    private GradientDrawable outline(int fill) {
        GradientDrawable frame = shape(fill, 10, 0);
        frame.setStroke(dp(3), 0xff24735e);
        return frame;
    }

    ArrayAdapter<String> choices(String[] items) {
        ArrayAdapter<String> adapter = new ArrayAdapter<String>(context, android.R.layout.simple_spinner_item, items) {
            @Override public View getView(int position, View recycled, ViewGroup parent) {
                TextView item = (TextView) super.getView(position, recycled, parent);
                item.setTextColor(INK);
                return item;
            }
            @Override public View getDropDownView(int position, View recycled, ViewGroup parent) {
                TextView item = (TextView) super.getDropDownView(position, recycled, parent);
                if (recycled == null) {
                    if (Build.VERSION.SDK_INT >= 29) item.setForceDarkAllowed(false);
                    item.setTextColor(INK);
                    item.setMinHeight(dp(48));
                    // The popup list moves selection with the D-pad while the list itself holds focus.
                    StateListDrawable states = new StateListDrawable();
                    states.addState(new int[]{android.R.attr.state_selected}, outline(MINT));
                    states.addState(new int[]{android.R.attr.state_pressed}, outline(MINT));
                    states.addState(new int[]{}, shape(Color.WHITE, 10, 0));
                    item.setBackground(states);
                }
                return item;
            }
        };
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        return adapter;
    }

    GradientDrawable shape(int color, int radius, int border) {
        GradientDrawable value = new GradientDrawable();
        value.setColor(color);
        value.setCornerRadius(dp(radius));
        if (border != 0) value.setStroke(dp(1), border);
        return value;
    }

    Drawable interactive(int color, int radius) {
        StateListDrawable states = new StateListDrawable();
        GradientDrawable focused = shape(color, radius, 0);
        focused.setStroke(dp(3), color == GREEN ? 0xffe9b75c : 0xff24735e);
        states.addState(new int[]{android.R.attr.state_focused}, focused);
        states.addState(new int[]{}, shape(color, radius, 0));
        return new RippleDrawable(ColorStateList.valueOf(0x30268368), states, null);
    }

    LinearLayout column() {
        LinearLayout view = new LinearLayout(context);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    LinearLayout row() {
        LinearLayout view = new LinearLayout(context);
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    void add(LinearLayout parent, View child, int top) {
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(MATCH, WRAP);
        layout.topMargin = dp(top);
        parent.addView(child, layout);
    }

    void share(LinearLayout parent, View child, int start) {
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(0, WRAP, 1f);
        layout.setMarginStart(dp(start));
        parent.addView(child, layout);
    }

    TextView text(LinearLayout parent, String label, int sp, int color, boolean bold, int margin) {
        TextView view = new TextView(context);
        view.setText(label);
        view.setTextColor(color);
        view.setTextSize(sp);
        view.setLineSpacing(0f, 1.14f);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        add(parent, view, margin);
        return view;
    }

    Button button(String label, int color, int size, Runnable action) {
        Button button = new Button(context);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextColor(color == GREEN ? Color.WHITE : GREEN);
        button.setTextSize(size);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setBackground(interactive(color, 12));
        button.setStateListAnimator(null);
        button.setGravity(Gravity.CENTER);
        button.setMinimumWidth(0);
        button.setMinWidth(0);
        button.setMinimumHeight(dp(48));
        button.setMinHeight(dp(48));
        button.setPadding(dp(5), dp(7), dp(5), dp(7));
        button.setOnClickListener(v -> action.run());
        return button;
    }
}
