package dev.threert.play;

import java.util.HashMap;
import java.util.HashSet;
import java.util.function.Consumer;
import android.hardware.input.InputManager;
import android.view.*;
import org.json.JSONObject;
import static dev.threert.play.Support.json;

/** Android can report a D-pad or trigger as both a key and an axis. Only
 * dispatch the first press and final release of each logical control. */
final class Pad implements InputManager.InputDeviceListener {
    private static final String[] digital={"left","right","up","down","l2","r2"};
    private static final class Device {
        final HashSet<Integer> keys=new HashSet<>();
        int axes;
        float lx,ly,rx,ry,lt,rt;
    }
    private final HashMap<Integer,Device> devices=new HashMap<>();
    private final HashMap<String,Integer> counts=new HashMap<>();
    private final Consumer<JSONObject> sink;
    private float lx,ly,rx,ry,lt,rt;

    // Pages polling a standard Gamepad apply their own steering dead zone.
    boolean standard;
    Pad(Consumer<JSONObject> sink){this.sink=sink;}

    private void button(String name,boolean down) {
        int n=counts.getOrDefault(name,0);
        if(down)counts.put(name,n+1);
        else if(n>1)counts.put(name,n-1);
        else counts.remove(name);
        if(n==(down ? 0 : 1))sink.accept(json("type","button","code",name,"down",down));
    }
    private static String mapping(int key) {
        return switch(key) {
            case KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_DPAD_CENTER,
                 KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "a";
            case KeyEvent.KEYCODE_BUTTON_B, KeyEvent.KEYCODE_ESCAPE -> "b";
            case KeyEvent.KEYCODE_BUTTON_X -> "x";
            case KeyEvent.KEYCODE_BUTTON_Y -> "y";
            case KeyEvent.KEYCODE_BUTTON_L1 -> "l1";
            case KeyEvent.KEYCODE_BUTTON_R1 -> "r1";
            case KeyEvent.KEYCODE_BUTTON_L2 -> "l2";
            case KeyEvent.KEYCODE_BUTTON_R2 -> "r2";
            case KeyEvent.KEYCODE_DPAD_UP -> "up";
            case KeyEvent.KEYCODE_DPAD_DOWN -> "down";
            case KeyEvent.KEYCODE_DPAD_RIGHT -> "right";
            case KeyEvent.KEYCODE_DPAD_LEFT -> "left";
            case KeyEvent.KEYCODE_BUTTON_THUMBL -> "l3";
            case KeyEvent.KEYCODE_BUTTON_THUMBR -> "r3";
            case KeyEvent.KEYCODE_BUTTON_START -> "start";
            case KeyEvent.KEYCODE_BUTTON_SELECT -> "select";
            default -> null;
        };
    }
    boolean key(KeyEvent e) {
        int key=e.getKeyCode();
        String name=mapping(key);
        if(name==null)return false;
        Device d=devices.computeIfAbsent(e.getDeviceId(),id->new Device());
        if(e.getAction()==KeyEvent.ACTION_DOWN && e.getRepeatCount()==0 && d.keys.add(key))button(name,true);
        if(e.getAction()==KeyEvent.ACTION_UP && d.keys.remove(key))button(name,false);
        return true;
    }
    private float axis(MotionEvent e,int id){
        float f=Math.max(-1f,Math.min(1f,e.getAxisValue(id)));
        if(standard)return f;
        return Math.abs(f)<.14f ? 0 : Math.copySign((Math.abs(f)-.14f)/.86f,f);
    }
    private static int bit(Device d,int index,float value){
        int bit=1<<index;
        return value>((d.axes&bit)!=0 ? .28f : .55f) ? bit : 0;
    }
    private void update(Device d,int axes) {
        int changed=axes^d.axes;
        d.axes=axes;
        for(int i=0;i<digital.length;i++){
            if((changed&(1<<i))!=0)button(digital[i],(axes&(1<<i))!=0);
        }
    }
    private void sticks() {
        float x=0,y=0,z=0,r=0,l=0,t=0;
        for(Device d:devices.values()){
            l=Math.max(l,d.lt); t=Math.max(t,d.rt);
            if(d.lx*d.lx+d.ly*d.ly>x*x+y*y){x=d.lx;y=d.ly;}
            if(d.rx*d.rx+d.ry*d.ry>z*z+r*r){z=d.rx;r=d.ry;}
        }
        if(x==lx && y==ly && z==rx && r==ry && l==lt && t==rt)return;
        lx=x;ly=y;rx=z;ry=r;lt=l;rt=t;
        sink.accept(json("type","axis","lx",lx,"ly",ly,"rx",rx,"ry",ry,"lt",lt,"rt",rt));
    }
    boolean move(MotionEvent e,boolean library) {
        if(!e.isFromSource(InputDevice.SOURCE_JOYSTICK))return false;
        Device d=devices.computeIfAbsent(e.getDeviceId(),id->new Device());
        if(e.getActionMasked()==MotionEvent.ACTION_CANCEL){
            update(d,0);
            d.lx=d.ly=d.rx=d.ry=d.lt=d.rt=0;
            sticks();
            return true;
        }
        float x=axis(e,MotionEvent.AXIS_HAT_X),y=axis(e,MotionEvent.AXIS_HAT_Y);
        float left=axis(e,MotionEvent.AXIS_X),up=axis(e,MotionEvent.AXIS_Y);
        if(library && x==0 && y==0){
            // A diagonal flick should advance a single card. Keep the first
            // direction until the stick crosses its release threshold.
            if((d.axes&3)!=0 && Math.abs(left)>.28f)x=left;
            else if((d.axes&12)!=0 && Math.abs(up)>.28f)y=up;
            else if(Math.abs(left)>Math.abs(up))x=left;
            else y=up;
        }
        float lt=Math.max(axis(e,MotionEvent.AXIS_LTRIGGER),axis(e,MotionEvent.AXIS_BRAKE));
        float rt=Math.max(axis(e,MotionEvent.AXIS_RTRIGGER),axis(e,MotionEvent.AXIS_GAS));
        update(d,bit(d,0,-x)|bit(d,1,x)|bit(d,2,-y)|bit(d,3,y)|bit(d,4,lt)|bit(d,5,rt));
        if(!library){
            d.lx=left;d.ly=up;d.lt=lt;d.rt=rt;
            InputDevice device=e.getDevice();
            boolean alt=device!=null && device.getMotionRange(MotionEvent.AXIS_Z)==null;
            d.rx=axis(e,alt?MotionEvent.AXIS_RX:MotionEvent.AXIS_Z);
            d.ry=axis(e,alt?MotionEvent.AXIS_RY:MotionEvent.AXIS_RZ);
            sticks();
        }
        return true;
    }
    // A new page or a suspended JS guest has its own input state.
    void clear() {
        devices.clear();
        counts.clear();
        lx=ly=rx=ry=lt=rt=0;
    }
    void release() {
        for(String name:counts.keySet())sink.accept(json("type","button","code",name,"down",false));
        devices.clear();
        counts.clear();
        sticks();
    }
    @Override public void onInputDeviceRemoved(int id) {
        Device d=devices.remove(id);
        if(d==null)return;
        for(int key:d.keys)button(mapping(key),false);
        update(d,0);
        sticks();
    }
    @Override public void onInputDeviceAdded(int id) {}
    @Override public void onInputDeviceChanged(int id) {onInputDeviceRemoved(id);}
}
