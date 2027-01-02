# The plush bear: its body as a distance field, its fur as strands. Writes out/bear.npz (metres, z up, facing -y).
import numpy as np
from skimage.measure import marching_cubes
from scipy.ndimage import map_coordinates, gaussian_filter
from scipy.spatial import cKDTree
rng=np.random.default_rng(7)
def R(ax,a):
    a=np.radians(a); c,s=np.cos(a),np.sin(a)
    return np.array({'x':[[1,0,0],[0,c,-s],[0,s,c]],'y':[[c,0,s],[0,1,0],[-s,0,c]],'z':[[c,-s,0],[s,c,0],[0,0,1]]}[ax])
I=np.eye(3)
# name, centre, radii, rotation, part (0 body, 1 muzzle, 2 sole/inner ear)
P=[('belly',(0,0,.115),(.098,.088,.112),I,0),('chest',(0,.004,.19),(.078,.068,.07),I,0),
   ('head',(0,-.008,.302),(.092,.084,.082),I,0),('muzzle',(0,-.082,.283),(.041,.036,.032),I,1)]
for s in(-1,1):
    P+=[('ear',(s*.077,.006,.372),(.034,.017,.034),R('y',s*22),0),('inner',(s*.076,-.0085,.371),(.021,.010,.021),R('y',s*22),2),
        ('arm',(s*.108,-.030,.172),(.034,.036,.074),R('x',-26)@R('y',-s*30),0),('hand',(s*.128,-.068,.118),(.034,.036,.034),I,0),
        ('leg',(s*.080,-.088,.048),(.044,.085,.045),R('z',s*20),0),('foot',(s*.105,-.160,.060),(.044,.030,.056),R('z',s*20),0),('sole',(s*.1115,-.1835,.060),(.032,.011,.042),R('z',s*20),2)]
h=.0035; lo=np.array([-.19,-.23,-.02]); hi=np.array([.19,.13,.43]); n=((hi-lo)/h).astype(int)
G=np.stack(np.meshgrid(*[lo[i]+h*np.arange(n[i]) for i in range(3)],indexing='ij'),-1)
def ell(p,c,r,M):
    q=(p-np.array(c))@M; r=np.array(r); k0=np.linalg.norm(q/r,axis=-1); k1=np.linalg.norm(q/r**2,axis=-1)+1e-9
    return k0*(k0-1)/k1
D=None; each=[]
for nme,c,r,M,part in P:
    d=ell(G,c,r,M); each.append((d,part)); k=.012 if nme in('ear','inner','sole','muzzle') else .02
    if D is None: D=d
    else:
        t=np.clip(.5+.5*(D-d)/k,0,1); D=D*(1-t)+d*t-k*t*(1-t)
D=np.maximum(D,-(G[...,2]-.002)) # sits flat
V,F,_,_=marching_cubes(gaussian_filter(D,.7),0,spacing=(h,)*3); V+=lo
g=np.stack(np.gradient(D,h),-1)
def field(a,p): return map_coordinates(a,((p-lo)/h).T,order=1)
def normal(p):
    v=np.stack([field(g[...,i],p) for i in range(3)],-1); return v/(np.linalg.norm(v,axis=1,keepdims=True)+1e-9)
def part(p):
    d=np.stack([field(e[0],p) for e in each],-1); i=d.argmin(1); return np.array([e[1] for e in each])[i]
tri=V[F]; fn=np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0]); area=np.linalg.norm(fn,axis=1)/2
N=900_000
i=rng.choice(len(F),N,p=area/area.sum()); u=rng.random((N,2)); u[u.sum(1)>1]=1-u[u.sum(1)>1]
root=tri[i,0]+u[:,:1]*(tri[i,1]-tri[i,0])+u[:,1:]*(tri[i,2]-tri[i,0])
nr=normal(root); pt=part(root)
keep=(root[:,2]>.006); root,nr,pt=root[keep],nr[keep],pt[keep]; N=len(root)
# flow: down and back from the face, tufts that lean together
flow=np.tile([0,.25,-.85],(N,1)); headz=root[:,2]>.245
f=root-np.array([0,-.11,.285]); f/=np.linalg.norm(f,axis=1,keepdims=True); flow[headz]=f[headz]+[0,.2,-.15]
flow-=nr*(flow*nr).sum(1,keepdims=True); flow/=np.linalg.norm(flow,axis=1,keepdims=True)+1e-6
T=9000; ti=rng.choice(N,T,replace=False); tree=cKDTree(root[ti]); dist,own=tree.query(root)
lean=rng.normal(0,1,(T,3)); lean=lean[own]; lean-=nr*(lean*nr).sum(1,keepdims=True)
L=np.choose(pt,[.0185,.0085,.0028])*(1+.22*rng.normal(0,1,T)[own]*(pt==0))*rng.uniform(.72,1.1,N)
L*=np.where((pt==0)&headz&(root[:,1]<-.055),.62,1) # shorter on the face
tip=root[ti][own]+nr*L[:,None]*.9 # towards the tuft's own tip
S=6; t=np.linspace(0,1,S)[None,:,None]
d0=nr+flow*.35+lean*.16+rng.normal(0,.16,(N,3)); d0/=np.linalg.norm(d0,axis=1,keepdims=True)
bend=flow*.75+lean*.28+np.array([0,0,-.25])
pts=root[:,None]+ (d0[:,None]*t+bend[:,None]*t**2*.55)*L[:,None,None]
clump=np.clip(1-dist/.0045,0,1)[:,None,None]*.55*(pt==0)[:,None,None]
pts+=(tip+bend*.45*L[:,None]-pts[:,-1])[:,None]*clump*t**1.5
w=rng.uniform(0,2*np.pi,(N,1,1)); side=np.cross(d0,flow); side/=np.linalg.norm(side,axis=1,keepdims=True)+1e-6
pts+=side[:,None]*np.sin(t*7+w)*t*L[:,None,None]*.05
pts[...,2]=np.maximum(pts[...,2],.0012)
base=np.array([[.47,.235,.085],[.72,.52,.32],[.60,.40,.24]])[pt]
var=(1+.16*rng.normal(0,1,(T,1))[own]+.10*rng.normal(0,1,(N,1))); col=np.clip(base*var,.02,.95)
def noface(p): # room for eyes and nose
    r=np.ones(len(p),bool)
    for c,rad in(((-.035,-.083,.315),.0105),((.035,-.083,.315),.0105),((0,-.118,.293),.0125)): r&=np.linalg.norm(p-np.array(c),axis=1)>rad
    return r
k=noface(root); order=rng.permutation(np.flatnonzero(k))
vp=part(V); vn=normal(V); vcol=np.array([[.47,.235,.085],[.72,.52,.32],[.60,.40,.24]])[vp]
np.savez('out/bear.npz',V=V.astype('f4'),F=F[:,::-1].astype('i4'),VN=vn.astype('f4'),VC=vcol.astype('f4'),S=pts[order].astype('f4'),C=col[order].astype('f4'),SN=nr[order].astype('f4'),L=L[order].astype('f4'),part=pt[order].astype('u1'))
print('verts',len(V),'strands',len(order),'z',V[:,2].min(),V[:,2].max())
