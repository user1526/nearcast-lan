package lan.nearcast.fixture;

import android.app.Activity;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;

/** Synthetic test content only. No network, storage or input permissions. */
public final class SignalActivity extends Activity {
    private volatile boolean closed;
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        boolean blue=getPackageName().endsWith("blue");
        setContentView(new Card(this,blue));
        new Thread(() -> play(blue)).start();
    }
    @Override protected void onDestroy() { closed=true; super.onDestroy(); }
    private void play(boolean blue){
        AudioTrack track=new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_ALL).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(48000)
                .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setTransferMode(AudioTrack.MODE_STREAM).setBufferSizeInBytes(19200).build();
        short[] data=new short[3840];
        // Distinct low-level diagnostic noise in opposite channels, no musical material.
        java.util.Random random=new java.util.Random(42);
        for(int i=0;i<data.length;i+=2)data[i+(blue?1:0)]=(short)(random.nextInt(1300)-650);
        try{
            track.play();
            for(int i=0;i<3000&&!closed;i++)if(track.write(data,0,data.length)<=0)break;
        }finally{track.release();}
    }
    static final class Card extends View {
        final boolean blue;
        final Paint paint=new Paint();
        boolean changed;
        Card(Context context,boolean blue) {
            super(context);
            this.blue=blue;
            setOnClickListener(view->{changed=!changed;invalidate();});
        }
        @Override protected void onDraw(Canvas c){
            c.drawColor(changed?0xff71349a:blue?0xff265fa9:0xff0e8868);
            paint.setColor(0xffff0044);
            c.drawRect(0,0,getWidth(),getHeight()/12f,paint);
            c.drawRect(0,getHeight()*11f/12f,getWidth(),getHeight(),paint);
            paint.setColor(0xffffffff);
            paint.setTextSize(38);
            c.drawText(blue?"Nearcast test B":"Nearcast test A",40,getHeight()/3f,paint);
        }
    }
}
