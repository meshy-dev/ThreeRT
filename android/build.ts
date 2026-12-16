// Builds a single arm64 APK using the Android SDK and the workspace's Rust toolchain.
// Run from any directory with Node 24; neither Android Studio nor a global Gradle is needed.
import { build } from 'esbuild';
import { nativeThree } from './tools/three-plugin.ts';
import { readSources } from './catalog/sources.ts';
import { entriesLock, readPlan } from './tools/plan-cache.ts';
import { graphicsPresets, profileFor } from './catalog/tuning/profiles.ts';
import { androidWgpuConfig } from './native/wgpu.ts';
import { validateInput } from './catalog/capabilities.ts';
import { mkdirSync, cpSync, readFileSync, writeFileSync, copyFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';

const root = import.meta.dirname;
// --build-dir: where intermediate files go (the iOS build reuses the JS bundles).
const buildDir = process.argv.indexOf('--build-dir');
const out = resolve(buildDir>1?process.argv[buildDir+1]:resolve(root, '../out/android'));
const cache = process.env.THREERT_ANDROID_HOME ?? join(homedir(), '.cache/threert-android');
const sdk = process.env.ANDROID_HOME;
const ndk = process.env.ANDROID_NDK_HOME ?? join(cache,'ndk');
const tool = process.env.ANDROID_BUILD_TOOLS ?? (sdk ? join(sdk,'build-tools/35.0.0') : join(cache,'build-tools/android-15'));
const jar = process.env.ANDROID_JAR ?? join(sdk ? join(sdk,'platforms') : join(cache,'platform'), 'android-35/android.jar');
const jdk = process.env.JAVA_HOME ?? join(cache,'jdk/Contents/Home');
const pre = join(ndk,'toolchains/llvm/prebuilt',process.platform==='darwin'?'darwin-x86_64':'linux-x86_64');
const jsc = process.env.THREERT_JSC_LIB_DIR ?? join(cache,'modern/oven-groups');
const bin = join(jdk,'bin');
const flags = new Set(process.argv.slice(2));
const preview = flags.has('--preview');
const apkName = preview ? 'ThreeRT-Preview.apk' : 'ThreeRT.apk';
const option = (name:string)=>{const i=process.argv.indexOf(name);return i>1?process.argv[i+1]:undefined;};
const profile = flags.has('--release')?'release':'device';
// --app <dir>: one packaged game instead of the library (cli/README.md). The
// folder is what `threert bundle` stages: game.js, app.json and the game's files.
const appDir = option('--app');
const app = appDir ? JSON.parse(readFileSync(join(appDir,'app.json'),'utf8')) : null;
if (app && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(app.id)) throw Error('app.json: id must be a reverse-DNS name');
if (app && preview) throw Error('--app and --preview are separate builds');
const env = {...process.env, JAVA_HOME:jdk, PATH:bin+':'+process.env.PATH,
  CXX_aarch64_linux_android:join(pre,'bin/aarch64-linux-android29-clang++'),
  AR_aarch64_linux_android:join(pre,'bin/llvm-ar'),
  THREERT_JSC_LIB_DIR:jsc, CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER:join(pre,'bin/aarch64-linux-android29-clang'),
  CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS:'--cfg pocket_guest_jsc_linux'};
const exec = (s:string, ...args:string[])=>execFileSync(s,args,{cwd:out,env,stdio:'inherit'});
const fresh=(dir:string)=>{const path=join(out,dir);rmSync(path,{recursive:true,force:true});mkdirSync(path,{recursive:true});return path;};
const assets=fresh('assets');
const js=async (file:string,entry:string|null,extra={})=>{
  await build({...(entry ? {entryPoints:[join(root,entry)]} : {}),outfile:join(assets,file+'.js'),bundle:true,
    legalComments:'external', minify:!flags.has('--debug-js'), target:'es2019',
    format:'iife', platform:'browser', define:{__ANDROID_HOST__:'true',__DEVELOPMENT__:String(profile==='device'),'process.env.NODE_ENV':'"production"'},...extra});
};
// A packaged game needs only the runtime and three.js; the library, the hosted
// player and the benchmark reference stay out of its APK.
await Promise.all([
  js('runtime','runtime/boot.ts'),
  js('three','runtime/three.ts',{plugins:[nativeThree()]}),
  ...(app?[]:[
    js('hud','runtime/hud.ts'),
    js('ui','ui/index.ts',{target:'es2019'}),
    js('player','catalog/player.ts'),
    js('pad','catalog/pad.ts'),
    ...(profile==='device'?[js('reference','bench/reference.ts'),js('three-reference','runtime/three.ts')]:[]),
    js('showcase','runtime/showcase.ts'),
  ]),
]);
const rustNotices=join(root,'native/licenses');
if(existsSync(rustNotices))cpSync(rustNotices,join(assets,'licenses/native'),{recursive:true});
const notices=join(root,'tools/jsc/notices');
if(existsSync(notices))cpSync(notices,join(assets,'licenses/jsc'),{recursive:true});
copyFileSync(join(root,'tools/jsc/locked_arrays.c'),join(assets,'licenses/jsc/locked_arrays.c'));
if(app){
  // The game's folder is served at https://app.threert.local/ (Bundled.java).
  cpSync(appDir!,join(assets,'app'),{recursive:true});
  if(!existsSync(join(assets,'app/game.js')))throw Error(`${appDir} has no game.js. Run threert bundle first.`);
  const validInput=validateInput(app.input,'app.json input');
  if(validInput.length)throw Error(validInput.join('\n'));
  writeFileSync(join(assets,'catalog.json'),JSON.stringify({provider:app.name,app:true,
    sources:[{id:'app',name:app.name,kind:'app',default:true}],
    games:[{slug:'app',title:app.name,source:'app',version:app.version,input:app.input,resolution:app.resolution??720}]}));
}else{
const {catalog,hosted}=readSources();
const {games,sources}=catalog;
// Each title says how it can be played and what that needs (android/INPUT.md), so
// a device can tell before opening it. Only a local project is unknown until it runs.
const local=new Set(sources.filter(s=>s.kind==='local').map(s=>s.id));
const inputProblems=games.flatMap(game=>local.has(game.source)&&!game.input?[]:validateInput(game.input,game.slug));
if(inputProblems.length)throw Error('Catalog input declarations:\n'+inputProblems.join('\n'));
const lock=entriesLock(hosted);
mkdirSync(join(assets,'plans'));
for(const game of hosted) {
  if(game.roomRequired)continue;
  const {additions, ...plan}=readPlan(game,lock);
  if(profile==='release')for(const module of Object.values(plan.modules))delete module.referenceOffset;
  writeFileSync(join(assets,'plans',game.entrySha256+'.json'),JSON.stringify(plan));
  const config=profileFor(game.entrySha256);
  if(!config)continue;
  Object.assign(game,{graphics:graphicsPresets(game.entrySha256)});
  // Bundle an optional extension on its own. The generic player never imports
  // the catalog registry, and a launch evaluates only its exact revision.
  const {adapter,sha256,auto}=config;
  const source=JSON.stringify('./catalog/tuning/'+adapter+'.ts');
  await js('tuning/'+sha256,null,{stdin:{resolveDir:root,loader:'ts',contents:
    `import create from ${source};globalThis.__threeRTAdapter={...${JSON.stringify({sha256,auto,additions})},create};`}});
}
writeFileSync(join(assets,'catalog.json'),JSON.stringify(catalog));
}
if (flags.has('--js-only')) process.exit(0);
if (!flags.has('--reuse-native')) {
  exec('cargo','--config',androidWgpuConfig(),'build','--locked','--profile',profile,'--manifest-path',join(root,'native/Cargo.toml'),'--target','aarch64-linux-android');
}
const libs=fresh('lib/arm64-v8a');
copyFileSync(join(jsc,'libjsc.so'),join(libs,'libjsc.so'));
copyFileSync(join(pre,'sysroot/usr/lib/aarch64-linux-android/libc++_shared.so'),join(libs,'libc++_shared.so'));
copyFileSync(process.env.THREERT_ANDROID_NATIVE_LIBRARY ?? join(root,'native/target/aarch64-linux-android',profile,'libthreert_android.so'),join(libs,'libthreert_android.so'));
const classes=fresh('classes');
const files = (p:string,ext:string)=>readdirSync(p,{recursive:true,encoding:'utf8'}).filter(s=>s.endsWith(ext)).map(s=>join(p,s));
exec(join(bin,'javac'),'-source','17','-target','17','-encoding','UTF-8','-Xlint:unchecked','-classpath',jar,'-d',classes,...files(join(root,'app/src'),'.java'),
    ...files(join(root,profile==='device'?'bench/dev':'app/release'),'.java'));
exec(join(tool,'d8'),'--release','--min-api','29','--lib',jar,'--output',out,...files(classes,'.class'));
// Keep the Java and JNI class names while giving the preview, or a packaged game,
// its own Android id and data directory.
let manifest=join(root,'app/AndroidManifest.xml'),res=join(root,'app/res');
const identity:string[]=[];
if (preview) {
  const xml=readFileSync(manifest,'utf8').replace('android:label="ThreeRT"', 'android:label="ThreeRT Preview"');
  manifest=join(out,'AndroidManifest.xml');
  writeFileSync(manifest,xml);
  identity.push('--rename-manifest-package','dev.threert.preview');
}
if(app){
  // Same classes, the game's name, id, version and icon. A development build
  // may load the game from the CLI's dev server on this device's loopback.
  res=fresh('res');
  cpSync(join(root,'app/res'),res,{recursive:true});
  if(existsSync(join(appDir!,'icon.png'))){
    mkdirSync(join(res,'drawable-nodpi'),{recursive:true});
    copyFileSync(join(appDir!,'icon.png'),join(res,'drawable-nodpi/app_icon.png'));
    for(const f of ['icon.xml','icon_background.xml','icon_foreground.xml','icon_monochrome.xml'])rmSync(join(res,'drawable',f),{force:true});
    writeFileSync(join(res,'drawable/icon.xml'),'<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'+
      '  <background android:drawable="@drawable/app_icon"/>\n  <foreground android:drawable="@android:color/transparent"/>\n</adaptive-icon>\n');
  }
  const escape=(v:string)=>v.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
  let text=readFileSync(manifest,'utf8').replace('android:label="ThreeRT"',`android:label="${escape(app.name)}"`)
    .replace('\n        <category android:name="android.intent.category.LEANBACK_LAUNCHER"/>','');
  if(profile==='device'){
    mkdirSync(join(res,'xml'),{recursive:true});
    writeFileSync(join(res,'xml/dev_network.xml'),'<network-security-config>\n  <domain-config cleartextTrafficPermitted="true">\n'+
      '    <domain includeSubdomains="false">127.0.0.1</domain>\n    <domain includeSubdomains="false">localhost</domain>\n  </domain-config>\n</network-security-config>\n');
    text=text.replace('android:usesCleartextTraffic="false"','android:usesCleartextTraffic="false" android:networkSecurityConfig="@xml/dev_network"');
  }
  manifest=join(out,'AndroidManifest.xml');
  writeFileSync(manifest,text);
  identity.push('--rename-manifest-package',app.id,'--version-code',String(app.build),'--version-name',app.version,'--replace-version');
}
exec(join(tool,'aapt2'),'compile','--dir',res,'-o','res.zip');
exec(join(tool,'aapt2'),'link',...(profile==='device'?['--debug-mode']:[]),'-o','base.apk','-I',jar,'--manifest',manifest,'-A',assets,'--min-sdk-version','29','--target-sdk-version','35',...identity,'res.zip');
exec('zip','-q','-9','base.apk','classes.dex',...readdirSync(libs).filter(x=>x.endsWith('.so')).map(x=>'lib/arm64-v8a/'+x));
exec(join(tool,'zipalign'),'-f','-P','16','4','base.apk','aligned.apk');
const key=process.env.THREERT_ANDROID_KEY ?? join(cache,'dev-key.pk8');
const cert=process.env.THREERT_ANDROID_CERT ?? join(cache,'dev-cert.pem');
if (!existsSync(key) || !existsSync(cert)) throw Error('Configure signing files. See android/README.md.');
const output=resolve(option('--out')??join(out,apkName));
mkdirSync(dirname(output),{recursive:true});
exec(join(tool,'apksigner'),'sign','--key',key,'--cert',cert,'--out',output,'aligned.apk');
exec(join(tool,'apksigner'),'verify',...(app?[]:['--verbose']),output);
const apk=readFileSync(output);
console.log(`${output} · ${(apk.length/1048576).toFixed(1)} MiB · ${createHash('sha256').update(apk).digest('hex')}`);
