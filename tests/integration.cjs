// Runs the actual helper, global and player code, and HTTP web UI assets against a mock IINA API.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const {spawn} = require("node:child_process");
const os = require("node:os");

const src=path.resolve(__dirname,"../src");
let proc, closed=false;
const events={};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"iina-lan-test-"));
const props={"idle-active":false,"media-title":"Example movie","time-pos":120,duration:3600,seekable:true,pause:false,volume:50,"volume-max":200,mute:false,"playlist-pos":1,"playlist-count":3};
const tracks=[{id:1,type:"audio",lang:"en",title:"English",codec:"aac"},{id:2,type:"audio",lang:"uk",title:"Ukrainian",codec:"aac"},{id:3,type:"sub",lang:"en",title:"English"}];
const audio={id:1}, subtitle={id:0};
Object.defineProperties(audio,{volume:{get:()=>props.volume,set:v=>props.volume=v},muted:{get:()=>props.mute,set:v=>props.mute=v}});
let trackReads=0;
function prop(n){
 if(n==="aid")return String(audio.id);
 if(n==="sid")return String(subtitle.id);
 if(n==="track-list/count"){trackReads++;return tracks.length;}
 const m=n.match(/^track-list\/(\d+)\/(.+)$/);
 if(m)return tracks[Number(m[1])]?.[m[2]];
 return props[n];
}
const filePath=p=>p.startsWith("@tmp/")?path.join(tmp,p.slice(5)):p;
const file={exists:p=>p.endsWith("/python3")||fs.existsSync(filePath(p)),read:p=>fs.readFileSync(filePath(p),"utf8"),write:(p,data)=>{const dest=filePath(p);fs.writeFileSync(dest+".tmp",data);fs.renameSync(dest+".tmp",dest)},delete:p=>fs.unlinkSync(filePath(p))};
const timer=(fn,ms)=>setTimeout(()=>{if(!closed)fn()},ms);
const interval=(fn,ms)=>setInterval(()=>{if(!closed)fn()},ms);
let screenshots=0;
const mainAPI={file,console,utils:{resolvePath:filePath},core:{window:{loaded:true,fullscreen:false},audio,subtitle,pause:()=>props.pause=true,resume:()=>props.pause=false,seekTo:v=>props["time-pos"]=v,seek:v=>props["time-pos"]+=v},mpv:{getNumber:prop,getString:prop,getFlag:n=>!!prop(n),command:(name,args)=>{assert.equal(name,"screenshot-to-file");assert.equal(args[1],"video");assert(args[0].startsWith(tmp));screenshots++;fs.writeFileSync(args[0],Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDl6KKK9Q4D/9k=","base64"));}},playlist:{playPrevious:()=>props["playlist-pos"]--,playNext:()=>props["playlist-pos"]++},event:{on:(name,cb)=>events[name]=cb}};
const globalAPI={file,utils:{open(){},exec(exe,args,cwd){if(exe.includes("scutil"))return Promise.resolve({status:0,stdout:"test-mac\n"});assert.equal(cwd,"@tmp/");return new Promise((resolve,reject)=>{proc=spawn("python3",args,{cwd:tmp,stdio:["ignore","pipe","pipe"]});let stderr="";proc.stderr.on("data",v=>stderr+=v);proc.on("error",reject);proc.on("exit",status=>resolve({status,stderr}));});}},console,menu:{item:(...args)=>args,addItem(){}}};
const run=(file,iina)=>vm.runInNewContext(fs.readFileSync(path.join(src,file),"utf8"),{iina,setTimeout:timer,clearTimeout,setInterval:interval,clearInterval,require:p=>require(path.join(src,p)),console},{filename:file});
async function waitFor(fn){for(let i=0;i<60;i++){if(await fn())return;await new Promise(r=>setTimeout(r,100))}throw Error("Timed out")}
async function main(){
 run("global.js",globalAPI);run("main.js",mainAPI);
 await waitFor(async()=>{try{return (await fetch("http://127.0.0.1:8765/")).ok}catch{return false}});
 const endpoint="http://127.0.0.1:8765/api";
 const response=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-IINA-Remote":"1",Origin:"http://evil.example"},body:'{"action":"state"}'});assert.equal(response.status,403);
 assert.equal((await fetch("http://127.0.0.1:8765/bridge/poll")).status,404);
 assert.equal((await fetch(endpoint,{method:"POST",headers:{"X-IINA-Remote":"1","Content-Type":"application/json"},body:'{"action":"shell"}'})).status,400);
 const api=async(action,value,session,player,manual)=>await(await fetch(endpoint,{method:"POST",headers:{"X-IINA-Remote":"1","Content-Type":"application/json"},body:JSON.stringify({action,value,session,player,manual})})).json();
 assert.equal((await api("state")).state.active,false);
 events["iina.file-loaded"]();
 const initial=await api("state");assert.equal(initial.state.title,"Example movie");assert.equal(initial.state.tracks.length,3);assert.equal(initial.state.maxVolume,200);
 const session=initial.state.session;
 const initialTrackReads=trackReads;
 await api("state");await api("state");
 assert.equal(trackReads,initialTrackReads,"Repeated state polls reuse track metadata");
 const fastStarted=Date.now();
 assert.equal((await api("pause",undefined,session)).accepted,true);
 assert.equal(props.pause,true);
 assert.equal((await api("play",undefined,session)).accepted,true);
 assert.equal(props.pause,false);
 assert.equal(trackReads,initialTrackReads,"Play/pause never enumerate tracks");
 console.log("Mock play+pause round trip (ms):",Date.now()-fastStarted);
 await new Promise(r=>setTimeout(r,550));
 const image=async session=>fetch("http://127.0.0.1:8765/preview",{method:"POST",headers:{"X-IINA-Remote":"1","Content-Type":"application/json"},body:JSON.stringify({session})});
 const first=await image(session);assert.equal(first.status,200);assert.equal(first.headers.get("Content-Type"),"image/jpeg");assert((await first.arrayBuffer()).byteLength>100);
 const second=await image(session);assert.equal(second.status,200);assert.equal(screenshots,1);
 await new Promise(r=>setTimeout(r,3100));
 const refreshed=await image(session);assert.equal(refreshed.status,200);assert.equal(screenshots,2);
 assert.equal((await image("invalid-session")).status,204);
 assert.equal((await api("preview",undefined,session)).error,"Invalid command");
 assert.equal((await fetch("http://127.0.0.1:8765/preview")).status,404);

 const commands=[["fullscreen",true,()=>mainAPI.core.window.fullscreen===true],["fullscreen",false,()=>mainAPI.core.window.fullscreen===false],["pause",undefined,()=>props.pause===true],["play",undefined,()=>props.pause===false],["skip",10,()=>props["time-pos"]===130],["skip",-10,()=>props["time-pos"]===120],["seek",600,()=>props["time-pos"]===600],["volume",35,()=>props.volume===35],["mute",undefined,()=>props.mute===true],["audio",2,()=>audio.id===2],["subtitle",3,()=>subtitle.id===3],["subtitle",0,()=>subtitle.id===0],["next",undefined,()=>props["playlist-pos"]===2],["previous",undefined,()=>props["playlist-pos"]===1]];
 for(const [action,value,check] of commands){const result=await api(action,value,session);assert.equal(result.accepted,true,JSON.stringify(result));assert(check(),action)}
 assert((await api("fullscreen","true",session)).error);
 assert.equal(mainAPI.core.window.fullscreen,false);
 mainAPI.core.window.fullscreen=true;
 await waitFor(async()=> (await api("state")).state.fullscreen===true);
 mainAPI.core.window.fullscreen=false;
 assert((await api("audio",99,session)).error);assert.equal(audio.id,2);
 assert((await api("volume",201,session)).error);assert.equal(props.volume,35);
 events["iina.file-started"]();assert.equal((await api("state")).state.active,false);
 events["iina.file-loaded"]();
 const stale=await api("volume",90,session);assert(stale.error);assert.equal(props.volume,35);
 const html=await(await fetch("http://127.0.0.1:8765/")).text();
 assert(html.includes('id="fullscreen"'));assert(html.includes('id="seek"'));assert(html.includes('id="subtitle"'));
 const browserCode=html.match(/<script>([\s\S]*?)<\/script>/)[1];
 new vm.Script(browserCode);
 // Exercise the real UI command functions with an unresolved network request.
 const uiContext={assert,state:null,selectedPlayer:"win",selectionRevision:0,commandRevision:0,lastControl:0,commands:[],fullscreenIntent:null,commandBusy:false,pollBusy:true,pollTimer:null,clearTimeout(){},schedule(){},nextTurn:()=>new Promise(r=>setImmediate(r)),calls:[],pending:[],$:()=>({textContent:""})};
 uiContext.render=s=>uiContext.state=s;
 uiContext.api=(action,value)=>{uiContext.calls.push({action,value});return new Promise(resolve=>uiContext.pending.push(resolve))};
 await vm.runInNewContext(browserCode.slice(browserCode.indexOf("function optimistic("),browserCode.indexOf('$("player").onchange='))+`
(async()=>{
 state={active:true,session:"win:1",paused:false,position:20,duration:100,volume:50};
 send("pause");assert.equal(state.paused,true);
 assert.equal(calls.length,1);assert.equal(calls[0].action,"pause");
 send("play");assert.equal(state.paused,false);
 send("skip",10);send("skip",10);assert.equal(state.position,40);
 send("volume",60);send("volume",70);assert.equal(state.volume,70);
 for(let i=0;i<8&&(pending.length||commands.length||commandBusy);i++){if(pending.length)pending.shift()({accepted:true});await nextTurn()}
 assert.deepEqual(calls.map(c=>c.action).join(","),"pause,play,skip,skip,volume");
 assert.equal(calls[calls.length-1].value,70);
})()`,uiContext);
 const labels=vm.runInNewContext(browserCode.slice(browserCode.indexOf("const languageNames"),browserCode.indexOf("function format"))+"\n[trackLabel({id:2,title:'MTV / Weird Dub',lang:'rus',codec:'ac3'}),trackLabel({id:3,title:'Unpredictable title',lang:'custom-value'}),displayLanguage('eng')]");
 assert.equal(labels[0],"MTV / Weird Dub · Russian · ac3");assert.equal(labels[1],"Unpredictable title · custom-value");assert.equal(labels[2],"English");
 assert.equal((await fetch("http://127.0.0.1:8765/icon.png")).headers.get("Content-Type"),"image/png");
 const firstId=initial.player;
 const secondEvents={};
 let secondPaused=false, secondScreenshots=0;
 const secondProp=n=>n==="media-title"?"Another movie":n==="pause"?secondPaused:prop(n);
 const secondAPI={...mainAPI,
  core:{...mainAPI.core,window:{loaded:true,fullscreen:false},pause:()=>secondPaused=true,resume:()=>secondPaused=false},
  mpv:{...mainAPI.mpv,getString:secondProp,getNumber:secondProp,getFlag:n=>!!secondProp(n),
    command:(name,args)=>{secondScreenshots++;mainAPI.mpv.command(name,args)}},
  event:{on:(name,cb)=>secondEvents[name]=cb}
 };
 run("main.js",secondAPI);
 secondEvents["iina.file-loaded"]();
 secondEvents["iina.window-main.changed"](true);
 const latest=await api("state");
 const secondId=latest.player, secondSession=latest.state.session;
 assert.notEqual(firstId,secondId);assert.equal(latest.state.title,"Another movie");
 assert.equal(latest.players.length,2);
 assert.equal((await api("fullscreen",true,secondSession,secondId)).accepted,true);
 assert.equal(secondAPI.core.window.fullscreen,true);
 assert.equal(mainAPI.core.window.fullscreen,false);
 assert.equal((await api("state",undefined,undefined,secondId,true)).state.fullscreen,true);
 assert.equal((await api("fullscreen",false,secondSession,secondId)).accepted,true);
 assert.equal(secondAPI.core.window.fullscreen,false);
 // Both playing: keep the current selection in automatic mode.
 assert.equal((await api("state",undefined,undefined,firstId,false)).player,firstId);
 const pinned=await api("state",undefined,undefined,firstId);
 assert.equal(pinned.player,firstId);assert.equal(pinned.state.title,"Example movie");
 assert.equal((await api("pause",undefined,pinned.state.session,firstId)).accepted,true);
 assert.equal(props.pause,true);assert.equal(secondPaused,false);
 // Automatic switches to the only playing window; manual stays on the paused one.
 await waitFor(async()=> (await api("state",undefined,undefined,firstId,false)).player===secondId);
 assert.equal((await api("state",undefined,undefined,firstId,true)).player,firstId);
 assert((await api("pause",undefined,pinned.state.session,secondId)).error);
 assert.equal(secondPaused,false);
 assert.equal((await api("pause",undefined,secondSession,secondId)).accepted,true);
 assert.equal(secondPaused,true);
 await waitFor(async()=> (await api("state")).players.every(p=>!p.playing));
 events["iina.window-main.changed"](true);
 assert.equal((await api("state",undefined,undefined,secondId)).player,secondId);
 assert.equal((await api("state")).player,firstId);
 assert.equal((await api("state",undefined,undefined,secondId,false)).player,secondId);
 // Four contexts: paused, newly playing, and explicit selection all remain independent.
 function extraPlayer(title, initiallyPaused){
   const ev={};let paused=initiallyPaused;
   const get=n=>n==="media-title"?title:n==="pause"?paused:prop(n);
   run("main.js",{...mainAPI,core:{...mainAPI.core,pause:()=>paused=true,resume:()=>paused=false},
     mpv:{...mainAPI.mpv,getString:get,getNumber:get,getFlag:n=>!!get(n)},
     event:{on:(name,cb)=>ev[name]=cb}});
   ev["iina.file-loaded"]();
   return {events:ev,setPaused:v=>paused=v};
 }
 const third=extraPlayer("Third movie",true), fourth=extraPlayer("Fourth movie",false);
 const auto=await api("state",undefined,undefined,firstId,false);
 assert.equal(auto.players.length,4);assert.equal(auto.state.title,"Fourth movie");
 assert.equal((await api("state",undefined,undefined,firstId,true)).player,firstId);
 const thirdId=auto.players.find(p=>p.title==="Third movie").id;
 const fourthId=auto.player;
 third.setPaused(false);
 await waitFor(async()=> (await api("state",undefined,undefined,fourthId,false)).players.filter(p=>p.playing).length===2);
 assert.equal((await api("state",undefined,undefined,fourthId,false)).player,fourthId);
 fourth.setPaused(true);
 await waitFor(async()=> (await api("state",undefined,undefined,fourthId,false)).player===thirdId);
 third.events["iina.window-will-close"]();fourth.events["iina.window-will-close"]();
 assert.equal((await api("state",undefined,undefined,firstId,false)).player,firstId);
 await new Promise(r=>setTimeout(r,3100));
 assert.equal((await image(secondSession)).status,200);assert.equal(secondScreenshots,1);
 events["iina.file-started"]();
 const loading=await api("state",undefined,undefined,firstId);
 assert.equal(loading.player,firstId);assert.equal(loading.state.active,false);
 assert.equal(loading.players.find(p=>p.id===firstId).loading,true);
 events["iina.file-loaded"]();
 const reloaded=await api("state",undefined,undefined,firstId);
 assert.equal(reloaded.player,firstId);assert.notEqual(reloaded.state.session,pinned.state.session);
 events["iina.window-will-close"]();
 assert((await api("play",undefined,reloaded.state.session,firstId)).error);
 assert.equal(secondPaused,true);
 const fallback=await api("state",undefined,undefined,firstId);
 assert.equal(fallback.player,secondId);assert.equal(fallback.players.length,1);
 secondEvents["iina.window-will-close"]();
 assert.equal((await api("state")).state.active,false);
 console.log("PASS: file bridge without iina.http or global messages, HTTP restrictions, HTML served and script parses, preview JPEG and cache, literal track titles, all commands, stale sessions, four-window automatic/manual selection, preview routing, loading and close fallback");
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{closed=true;if(proc)proc.kill();setTimeout(()=>{fs.rmSync(tmp,{recursive:true,force:true});process.exit(process.exitCode||0)},100)});
