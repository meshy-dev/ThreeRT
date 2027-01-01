# Views in three.js axes (y up; the camera looks towards -z). views.py probe|train|test
import json,sys,math,random
def sunlight(h): # h 0..1: low and warm, to high and pale
    return [1.0,.56+.34*h,.26+.50*h]
def view(i,az,el,dist,look,fov,saz,sel,turn):
    e=[look[0]+dist*math.cos(el)*math.sin(az),look[1]+dist*math.sin(el),look[2]+dist*math.cos(el)*math.cos(az)]
    h=max(0,min(1,(sel-.18)/.6)); d=[-math.cos(sel)*math.cos(saz),math.sin(sel),math.cos(sel)*math.sin(saz)]
    return dict(id=i,eye=e,look=look,fov=fov,sun=d,sunPower=13+7*h,sunColor=sunlight(h),skyPower=20,skyColor=[.62,.78,1.0],turn=turn)
if __name__=='__main__':
    r=random.Random({'train':1,'test':2,'probe':3}[sys.argv[1]])
    if sys.argv[1]=='probe': V=[view(0,0,.12,1.15,[0,.2,0],32,.25,.42,0),view(1,-.25,.06,.62,[.02,.28,.10],30,-.1,.3,.15),view(2,.5,.18,.7,[-.2,.33,-.1],30,-.45,.35,-.3)]
    else:
        V=[]
        for i in range(int(sys.argv[2])):
            k=r.random()
            if k<.45: look=[r.uniform(-.08,.08),r.uniform(.15,.26),r.uniform(-.05,.05)]; dist=r.uniform(.8,1.35)
            elif k<.75: look=[.02+r.uniform(-.07,.07),r.uniform(.12,.36),.13+r.uniform(-.05,.02)]; dist=r.uniform(.36,.8)
            elif k<.90: look=[-.235+r.uniform(-.05,.05),r.uniform(.2,.44),-.08]; dist=r.uniform(.42,.8)
            else: look=[.23+r.uniform(-.06,.06),r.uniform(.05,.28),r.uniform(-.1,.12)]; dist=r.uniform(.45,.8)
            V.append(view(i,r.uniform(-.62,.62),r.uniform(.0,.38),dist,look,r.uniform(26,36),r.uniform(-.62,.5),r.uniform(.16,.72),r.uniform(-.7,.7)))
    json.dump(V,sys.stdout)
