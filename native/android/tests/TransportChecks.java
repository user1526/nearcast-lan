package lan.nearcast;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import javax.imageio.ImageIO;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** JVM integration probe, intentionally outside the Android app source set. */
public final class TransportChecks {
    public static void main(String[] args) {
        try { check(); System.exit(0); }
        catch(Throwable failure) { failure.printStackTrace(); System.exit(1); }
    }

    private static void check() throws Exception {
        MonitorChecks.run();
        for (String input:new String[]{"http://localhost:4777","192.168.1.1:0043","10.1.2.3//","8.8.8.8","https://github.com","10.500.0.1:4777",
          "https://172.32.1.2","10.0.0.1:0","192.168.1.8?foo=1","http://10.0.0.1:15/api",
          "http://10.0.0.1@host","http://010.0.0.1","169.253.1.1","http://127.0.0.1:8800"}) {
            try { RoomAddress.normalize(input); throw new AssertionError("Accepted invalid address"); }
            catch(IllegalArgumentException expected) {}
        }
        if(!RoomAddress.normalize("https://172.16.0.2:443/").equals("https://172.16.0.2")) throw new AssertionError("HTTPS");
        if(!RoomAddress.normalize(" 192.168.1.99/ ").equals("https://192.168.1.99:4777")) throw new AssertionError("HTTPS default");
        if(!RoomAddress.normalize("192.168.1.99:4888").equals("https://192.168.1.99:4888")) throw new AssertionError("HTTPS custom port");
        if(!RoomAddress.normalize("http://192.168.1.99:4777").equals("http://192.168.1.99:4777")) throw new AssertionError("explicit HTTP");
        if(!RoomAddress.label("A\u202eB","C").equals("AB")) throw new AssertionError("Label");
        String invite = "nearcast://join?address=https%3A%2F%2F192.168.1.8%3A4777";
        RoomAddress.Invite invitation = new RoomAddress.Invite(invite+"&mode=audio");
        if(!invitation.audio || !invitation.address.equals("https://192.168.1.8:4777") ||
            new RoomAddress.Invite(invite).audio || new RoomAddress.Invite(invite+"&mode=screen").audio)
            throw new AssertionError("Wrong capture mode");
        for (String suffix: new String[]{"&mode=x","&mode=","&mode=audio&mode=screen","&address=x",
            "#extra","&code=012345","&mode=screen&key=x","&"}) {
            try { new RoomAddress.Invite(invite+suffix); throw new AssertionError("Wrong invite accepted"); }
            catch (IllegalArgumentException expected) {}
        }
        BufferedReader input=new BufferedReader(new InputStreamReader(System.in));
        ShareSpec spec=new ShareSpec(input.readLine(),input.readLine(),"Android transport",true,
            new int[4],new int[]{12001,12002},new String[]{"Left","Right"});
        String full = input.readLine();
        if (full.length() <= 640_000 || full.length() > RoomLink.MAX_STATE_CHARS ||
            new org.json.JSONObject(full).getJSONObject("room").getJSONArray("items").length()!=80)
            throw new AssertionError("Full snapshot incompatible");
        CountDownLatch ready=new CountDownLatch(1), done=new CountDownLatch(1);
        AtomicReference<String> reason=new AtomicReference<>();
        RoomLink link=new RoomLink(spec,new RoomLink.Events(){
            public void ready(){ready.countDown();}
            public void stopped(String message){reason.set(message);done.countDown();}
            public void trackEnded(LiveTrack track){System.out.println("TRACK_STOPPED");}
        });
        link.open();
        try{
            if(!ready.await(8,TimeUnit.SECONDS))throw new AssertionError("Room could not connect "+reason.get());
            BufferedImage image=new BufferedImage(360,640,BufferedImage.TYPE_INT_RGB);
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();
            if(!ImageIO.write(image,"jpeg",bytes))throw new AssertionError("Cannot create JPEG");
            byte[] video=bytes.toByteArray();
            byte[][] pcm={new byte[LiveTrack.BYTES],new byte[LiveTrack.BYTES]};
            for (int i=0;i<LiveTrack.BYTES;i+=2) { pcm[0][i]=1; pcm[1][i]=2; }
            java.util.function.LongSupplier elapsed=()->System.nanoTime()/1_000_000L;
            MonitorTimeline.Delay delay=new MonitorTimeline.Delay().window(1).step(-1000);
            MonitorTimeline monitor=new MonitorTimeline(spec.tracks,delay,elapsed);
            PreviewTimeline preview=new PreviewTimeline(0,elapsed);
            link.preview(preview);
            PcmMixer.Output speaker=new PcmMixer.Output(0,PcmMixer.STEREO,100,0);
            short[] samples=new short[PcmMixer.BLOCK_SAMPLES];
            boolean restarted=false, mixed=false, single=false;
            link.monitor(monitor);
            for(int i=0;i<260 && !done.await(40,TimeUnit.MILLISECONDS);i++) {
                if(i%6==0)link.image(video);
                for(int j=0;j<2;j++)link.audio(spec.tracks[j],pcm[j]);
                if(!restarted && monitor.queued(0)>0 && monitor.queued(1)>0){
                    link.monitor(null);
                    if(monitor.queued(0)!=0 || monitor.queued(1)!=0)throw new AssertionError("Old history retained");
                    monitor=new MonitorTimeline(spec.tracks,delay,elapsed);
                    link.monitor(monitor);
                    restarted=true;
                }
                link.calibrate();
                monitor.render(elapsed.getAsLong(),speaker,samples);
                if(restarted && !mixed && samples[0]==3 && preview.frames()>0){
                    if(preview.due().jpeg!=video)throw new AssertionError("Preview did not reuse the uploaded JPEG");
                    mixed=true;
                    System.out.println("MONITOR_READY");
                }
                if(mixed && !single && spec.tracks[0].removed && samples[0]==2 && monitor.queued(0)==0){
                    if(link.audience()!=1)throw new AssertionError("Count only other room listeners");
                    single=true;
                    System.out.println("MONITOR_SINGLE");
                }
            }
            if(!single || monitor.queued(1)!=0)throw new AssertionError("Failed to clear returned PCM: "+monitor.status());
            if(!preview.closed() || preview.frames()!=0)throw new AssertionError("Preview not cleared at stop");
            if(!"主机已结束屏幕共享".equals(reason.get())) throw new AssertionError("Unexpected stop: "+reason.get());
            System.out.println("ANDROID_LINK_OK");
        }finally{link.stop("finished");}
    }
}
