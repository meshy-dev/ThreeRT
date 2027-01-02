# The models and textures of the still life, from Poly Haven (CC0), into ./assets
import json,os,sys,urllib.request as U
from concurrent.futures import ThreadPoolExecutor as T
H={'User-Agent':'asset-fetch/1.0'}
def get(u): return U.urlopen(U.Request(u,headers=H),timeout=60).read()
def save(u,p):
    if os.path.exists(p): return
    os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'wb').write(get(u))
def model(n,res='2k'):
    f=json.loads(get(f'https://api.polyhaven.com/files/{n}'))['gltf'][res]['gltf']; d=f'assets/{n}/'
    save(f['url'],d+f'{n}.gltf')
    for k,v in f['include'].items(): save(v['url'],d+k)
    return n
def tex(n,res='2k'):
    f=json.loads(get(f'https://api.polyhaven.com/files/{n}')); d=f'assets/{n}/'
    for k in ('Diffuse','nor_gl','Rough'): 
        if k in f: save(f[k][res]['jpg']['url'],d+k+'.jpg')
    return n
with T(6) as t:
    a=[t.submit(model,n) for n in ['marble_bust_01','brass_vase_04','food_pears_asian_01']]
    a+=[t.submit(tex,n) for n in ['beige_wall_001','oak_veneer_01']]
    for x in a:
        try: print('ok',x.result())
        except Exception as e: print('ERR',e)
