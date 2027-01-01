import torch, torch.nn as nn, torch.nn.functional as F
class Block(nn.Module):
    def __init__(s,c): super().__init__(); s.a=nn.Conv2d(c,c,3,padding=1); s.b=nn.Conv2d(c,c,3,padding=1); nn.init.zeros_(s.b.weight); nn.init.zeros_(s.b.bias)
    def forward(s,x): return x+s.b(F.relu(s.a(x)))
class Net(nn.Module):
    """Numbers of a cell of 4 x 4 pixels in, 60 out: light for the albedo of every 2 x 2 pixels, and light to add to each."""
    def __init__(s,ins=84,outs=60,cs=(48,96,160,224),n=(1,2,3,3),up=(1,2,2)):
        super().__init__(); s.cfg=dict(ins=ins,outs=outs,cs=cs,n=n,up=up); L=len(cs)
        s.inp=nn.Conv2d(ins,cs[0],3,padding=1)
        s.enc=nn.ModuleList(nn.Sequential(*[Block(c) for _ in range(k)]) for c,k in zip(cs,n))
        s.down=nn.ModuleList(nn.Conv2d(a,b,2,stride=2) for a,b in zip(cs,cs[1:]))
        s.upc=nn.ModuleList(nn.Conv2d(b,a,1) for a,b in zip(cs,cs[1:]))
        s.dec=nn.ModuleList(nn.Sequential(*[Block(c) for _ in range(k)]) for c,k in zip(cs[:-1],up))
        s.out=nn.Conv2d(cs[0],outs,3,padding=1); nn.init.normal_(s.out.weight,0,1e-3)
        with torch.no_grad(): s.out.bias[:12]=-.5; s.out.bias[12:]=-4
    def forward(s,x):
        h=int(x.shape[2]); p=-h%(2**len(s.down)); x=F.pad(x,(0,0,0,p)) if p else x
        x=s.inp(x); k=[]
        for i,e in enumerate(s.enc):
            x=e(x)
            if i<len(s.down): k.append(x); x=s.down[i](x)
        for i in reversed(range(len(s.down))): x=s.dec[i](F.interpolate(s.upc[i](x),scale_factor=2.,mode='nearest')+k[i])
        x=F.softplus(s.out(x)); return x[:,:,:h] if p else x
def picture(y,albedo): # y: 60 x h x w, albedo: 3 x 4h x 4w
    lit=F.pixel_shuffle(y[:,:12],2); H,W=lit.shape[-2:]
    lit=F.interpolate(lit,size=(H*2,W*2),mode='bilinear',align_corners=False)
    return albedo*lit+F.pixel_shuffle(y[:,12:],4)
