'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { decideLifecycleEffects, createStreamReactionGrace, graceDelayMs } = require('../services/streamReactionGrace');
const { staleEventReason, staleDeliveryReason } = require('../services/reliability/recoveryScope');
const base = Date.parse('2026-12-14T12:00:00Z');
const live = (id, startedAt = base) => ({ live: true, streamId: id, startedAt: new Date(startedAt).toISOString(), title: 'Kaizo', category: 'Pokemon Black' });
const copy = value => structuredClone(value);

// Exercise the actual recap manager with the production session reconciler,
// state writer, and record formats. Only storage, Twitch and AI are stubbed.
function fixture({ legacy = false } = {}) {
  let clock = base + 60000;
  let status = live('101');
  let lifecycle = legacy ? { lastStreamStartedAt: new Date(base), lastKnownStreamId: '101', lastLifecycleEventType: 'online', lastLifecycleEventAt: new Date(base) } : null;
  let graceMinutes = 5;
  let fail = false;
  const active = new Map(), ended = [], final = [], hints = [], managers = [];
  const originalLoad = Module._load, originalNow = Date.now;
  const path = require.resolve('../services/recapManager');
  delete require.cache[path];
  Date.now = () => clock;
  Module._load = function (id, parent, ...rest) {
    if (parent?.filename === path) {
      if (id === './streamLifecycle') return { getStreamLifecycleState: async () => copy(lifecycle), saveStreamLifecycleState: async (_channel, patch) => { lifecycle = { ...lifecycle, ...copy(patch) }; } };
      if (id === './streamRecapHistory') return {
        getActiveRecapState: async ({streamId}) => copy(active.get(streamId) || null),
        saveActiveRecapState: async ({streamId,state}) => { active.set(streamId,copy(state)); return { matched: true }; },
        saveActiveRecapDelta: async ({streamId,set,push}) => { const row=active.get(streamId); assert.ok(row); for(const [key,val] of Object.entries(set)) row[key]=copy(val); for(const [key,vals] of Object.entries(push)) row[key]=[...(row[key]||[]),...copy(vals)]; return {matched:true}; },
        clearStreamRecapsForStream: async ({streamId}) => { ended.push(streamId); active.delete(streamId); },
        getPendingFinalLearningJobs: async () => [], saveFinalLearningJob: async data => { final.push(copy(data)); },
        getFinalLearningJob: async () => null,
        getRecentStreamRecaps: async ({streamId}) => [{text:`history:${streamId}`}],
        getSessionMemoryBlocks: async ({streamId}) => [{detailedSummary:`memory:${streamId}`}]
      };
      if (id === './reliability/delivery') return { get: async () => null };
      if (id === './streamLore' || id === './viewerProfiles') return {};
      if (id === './geminiClient') return {cancelGeminiRequestsByLabelPrefix:()=>({queuedCancelled:0})};
      if (id === './recapGenerator') return {};
      if (id === './sessionMemory') return {normalizeSessionMemoryConfig:()=>({enabled:true})};
      if (id.endsWith('/twitchStreamStatus')) return {createTwitchStreamStatusClient:()=>({validateStoredToken:async()=>{},fetchStreamStatus:async()=>{if(fail)throw Error('Twitch unavailable');return copy(status);}})};
    }
    return originalLoad.call(this,id,parent,...rest);
  };
  let createRecapManager;
  try { ({createRecapManager}=require(path)); }
  finally { Module._load=originalLoad; delete require.cache[path]; }
  async function start() {
    const manager=createRecapManager({channelName:'test',client:{say:async()=>{}},getReconnectSettings:async()=>({graceMinutes}),getOfflineHint:async (from,through)=>hints.find(h=>h.timestamp>=from&&h.timestamp<=through)||null});
    managers.push(manager); await manager.start(); return manager;
  }
  return {start,active,ended,final,hints, now:()=>clock, setTime:v=>clock=v, setStatus:v=>status=v, setGrace:v=>graceMinutes=v,setFail:v=>fail=v,
    getLifecycle:()=>copy(lifecycle), async close(){for(const m of managers) await m.shutdown({persist:false});Date.now=originalNow;} };
}

test('short reconnect retains recap ID, history, memory, window, messages and original cadence even after a restart', async () => {
  const f=fixture();
  try {
    let m=await f.start();
    const initial=m.getStatus();
    assert.equal(initial.currentStreamId,'101');
    assert.ok(m.recordChatMessage({displayName:'viewer',rawMessage:'Remember this',twitchMessageId:'msg1'}));
    await m.flush();
    const off=f.now()+1000; f.setTime(off);f.setStatus({live:false});
    f.hints.push({timestamp:off,graceMinutes:5});
    await m.noteStreamLifecycleEvent({type:'stream.offline',timestamp:off,graceMinutes:5});
    assert.equal(m.getStatus().streamReconnecting,true);
    assert.equal(m.getStatus().reconnectDeadline,off+300000);
    assert.equal(m.getStatus().messagesInWindow,1);
    assert.equal(f.ended.length,0);
    f.setGrace(1); f.setTime(off+120000); // Existing deadline stays frozen.
    await m.shutdown(); m=await f.start();
    assert.equal(m.getStatus().streamReconnecting,true);
    assert.equal(m.getStatus().reconnectDeadline,off+300000);
    assert.equal(m.getStatus().windowId,initial.windowId);
    assert.equal(m.getStatus().messagesInWindow,1);
    const resume=off+150000;f.setTime(resume+1000);f.setStatus(live('102',resume));
    await m.noteStreamLifecycleEvent({type:'stream.online',event:{id:'102'},timestamp:f.now()});
    const after=m.getStatus();
    assert.equal(after.streamReconnecting,false);
    assert.equal(after.currentStreamId,'101');
    assert.equal(after.physicalStreamId,'102');
    assert.equal(after.windowId,initial.windowId);
    assert.equal(after.messagesInWindow,1);
    assert.equal(after.streamSessionStartedAt,initial.streamSessionStartedAt);
    assert.equal(after.twitchStreamStartedAt,resume);
    assert.deepEqual(await m.getCurrentStreamRecapHistory(),[{text:'history:101'}]);
    assert.equal((await m.getSessionMemoryStatus()).streamId,'101');
    assert.equal(f.ended.length,0);assert.equal(f.final.length,0);
  } finally {await f.close();}
});

test('confirmed continuous offline at the deadline ends once; API failure alone does not end', async () => {
  const f=fixture();
  try {
    const m=await f.start(); const off=f.now()+1000; f.setTime(off); f.setStatus({live:false});
    await m.noteStreamLifecycleEvent({type:'stream.offline',timestamp:off});
    f.setTime(off+300000);f.setFail(true);await m.checkStreamStatus();
    assert.equal(m.getStatus().streamReconnecting,true); assert.equal(f.ended.length,0);
    f.setFail(false);await m.checkStreamStatus();
    assert.equal(m.getStatus().streamLive,false);assert.deepEqual(f.ended,['101']);
    await m.checkStreamStatus();assert.deepEqual(f.ended,['101']);
    f.setTime(off+301000);f.setStatus(live('102',off+301000)); await m.checkStreamStatus();
    assert.equal(m.getStatus().currentStreamId,'102');assert.equal(m.getStatus().messagesInWindow,0);
  } finally {await f.close();}
});

test('restart after a reconnect which began before grace expiry preserves the original session even if observation is late', async()=>{
  const f=fixture();try {
    let m=await f.start();const id=m.getStatus().windowId;const off=f.now()+1000;f.setTime(off);f.setStatus({live:false});
    await m.noteStreamLifecycleEvent({type:'stream.offline',timestamp:off});await m.shutdown();
    f.setTime(off+600000);f.setStatus(live('102',off+60000));m=await f.start();
    assert.equal(m.getStatus().currentStreamId,'101');assert.equal(m.getStatus().windowId,id);assert.equal(f.ended.length,0);
  } finally {await f.close();}
});

test('legacy lifecycle state upgrades without changing the current stream ID',async()=>{
  const f=fixture({legacy:true});try {const m=await f.start();assert.equal(m.getStatus().currentStreamId,'101');assert.equal(f.getLifecycle().continuity.streamId,'101');}finally{await f.close();}
});

test('no new session or offline side effects on a verified short reconnect',()=>{
  const s={streamStateInitialized:true,streamLive:true,currentStreamId:'101',physicalStreamId:'102',logicalStreamStartedAt:base,twitchStreamStartedAt:base+180000,streamSegmentIds:['101','102']};
  const job={payload:{type:'stream.online',timestamp:base+180000,event:{id:'102'}}};
  assert.equal(decideLifecycleEffects(job,s).suppress,true);
  assert.equal(staleEventReason({...job,sessionStreamId:'102'},s,{now:base+180001}), '');
  assert.equal(staleDeliveryReason({sessionStreamId:'101'},s),'');
  assert.equal(staleEventReason({payload:{type:'channel.cheer',timestamp:base+1000},sessionStreamId:'101'},s,{now:base+180001}),'');
  assert.equal(decideLifecycleEffects({payload:{type:'stream.offline',timestamp:base+60000}},{...s,streamReconnecting:true}).wait,true);
});

test('shared grace settings use the existing VIP setting and respect the frozen ingress snapshot',async()=>{
  let value=5;const shared=createStreamReactionGrace({namespace:'test',readSharedSettings:async()=>({reconnectGraceMinutes:value}),writeSharedSettings:async p=>{value=p.reconnectGraceMinutes;},assertOperation:async()=>{}});
  assert.equal((await shared.getSettings()).graceMinutes,5);
  await shared.saveSettings({graceMinutes:7});assert.equal(value,7);
  assert.equal(graceDelayMs({type:'stream.offline',streamReactionGraceMinutes:5}),300000);
  await assert.rejects(shared.saveSettings({graceMinutes:61}),/0 to 60/);
});

test('missed offline webhook: polling alone preserves a short reconnect and a later long gap starts a new session',async()=>{
  const f=fixture();try {
    const m=await f.start();const id=m.getStatus().windowId;
    const off=f.now()+1000;f.setTime(off);f.setStatus({live:false});await m.checkStreamStatus();
    f.setTime(off+120000);f.setStatus(live('102',off+119000));await m.checkStreamStatus();
    assert.equal(m.getStatus().currentStreamId,'101');assert.equal(m.getStatus().windowId,id);
    const off2=f.now()+1000;f.setTime(off2);f.setStatus({live:false});await m.checkStreamStatus();
    f.setTime(off2+300000);await m.checkStreamStatus();
    assert.deepEqual(f.ended,['101']);
    f.setTime(off2+301000);f.setStatus(live('103',off2+301000));await m.checkStreamStatus();assert.equal(m.getStatus().currentStreamId,'103');
  }finally{await f.close();}
});

test('zero grace is configurable and ends a confirmed offline stream without waiting',async()=>{
  const f=fixture();try {f.setGrace(0);const m=await f.start();f.setTime(f.now()+1000);f.setStatus({live:false});await m.checkStreamStatus();assert.equal(m.getStatus().streamLive,false);assert.deepEqual(f.ended,['101']);}finally{await f.close();}
});

test('offline effect defers without consuming failure retries, suppresses on return and requires verified offline status', async()=>{
  let clock=base;let newer=null;
  const svc=createStreamReactionGrace({namespace:'test',now:()=>clock,getCollection:()=>({findOne:async()=>newer})});
  const job={_id:'off',messageId:'off',payload:{type:'stream.offline',timestamp:base,streamReactionGraceMinutes:5}};
  const decision=await svc.plan(job);assert.equal(decision.dueAt,base+300000);
  await assert.rejects(svc.checkOffline(job,decision,async()=>({live:false})),e=>e.eventDeferredUntil===base+300000);
  clock=base+300000;
  await assert.rejects(svc.checkOffline(job,decision,async()=>{throw Error('Unknown');}),/Unknown/);
  assert.equal((await svc.checkOffline(job,decision,async()=>({live:true}))).suppress,true);
  assert.equal((await svc.checkOffline(job,decision,async()=>({live:false}))).suppress,false);
  newer={payload:{type:'stream.online',timestamp:base+100000,event:{started_at:new Date(base+100000).toISOString()}}};
  assert.equal((await svc.checkOffline(job,decision,async()=>{throw Error('unneeded');})).suppress,true);
});

test('a durable logical lifecycle effect belongs to only one webhook, with retries retaining ownership',async()=>{
  const rows=new Map();const db={findOneAndUpdate:async(query,update)=>{if(!rows.has(query._id))rows.set(query._id,update.$setOnInsert);return copy(rows.get(query._id));}};
  const svc=createStreamReactionGrace({namespace:'test',getCollection:()=>db});
  const status={currentStreamId:'101',lastEndedStreamId:'101'};
  const first={messageId:'first',payload:{type:'stream.online'}};
  const dup={messageId:'duplicate',payload:{type:'stream.online'}};
  assert.equal(await svc.claimLifecycleEffect(first,status),true);assert.equal(await svc.claimLifecycleEffect(dup,status),false);assert.equal(await svc.claimLifecycleEffect(first,status),true);
  assert.equal(await svc.claimLifecycleEffect(dup,{currentStreamId:'102'}),true);
  assert.equal(await svc.claimLifecycleEffect({messageId:'off',payload:{type:'stream.offline'}},status),true);
});


test('late offline observation and an earlier new physical start preserve the recap and suppress another live notification', async () => {
  const f=fixture();try {
    let m=await f.start();const initial=m.getStatus();
    assert.ok(m.recordChatMessage({displayName:'viewer',rawMessage:'Keep the old window',twitchMessageId:'delayed-msg'}));
    await m.flush();
    const resume=f.now()+30000;
    // Twitch emits the disconnect notification after the new physical stream
    // started; the status endpoint still reports offline on that check.
    const off=resume+1500;f.setTime(off);f.setStatus({live:false});
    await m.noteStreamLifecycleEvent({type:'stream.offline',timestamp:off,graceMinutes:5});
    assert.equal(m.getStatus().streamReconnecting,true);
    assert.equal(m.getStatus().streamUptimeMs,null);
    await m.shutdown();
    f.setTime(off+30000);f.setStatus(live('102',resume));m=await f.start();
    await m.noteStreamLifecycleEvent({type:'stream.online',event:{id:'102',started_at:new Date(resume).toISOString()},timestamp:f.now()});
    const state=m.getStatus();
    assert.equal(state.streamReconnecting,false);
    assert.equal(state.currentStreamId,initial.currentStreamId);
    assert.equal(state.physicalStreamId,'102');
    assert.equal(state.streamUptimeMs,f.now()-resume);
    assert.equal(state.windowId,initial.windowId);
    assert.equal(state.messagesInWindow,1);
    assert.equal(state.nextRecapAt,initial.nextRecapAt);
    assert.equal(f.ended.length,0);assert.equal(f.final.length,0);
    const online={payload:{type:'stream.online',timestamp:f.now(),event:{id:'102',started_at:new Date(resume).toISOString()}}};
    assert.equal(decideLifecycleEffects(online,state).suppress,true);
    const svc=createStreamReactionGrace({namespace:'test',now:f.now,getCollection:()=>({findOne:async()=>null})});
    const offline={payload:{type:'stream.offline',timestamp:off,streamReactionGraceMinutes:5}};
    const decision=await svc.plan(offline);
    f.setTime(off+300000);
    assert.equal((await svc.checkOffline(offline,decision,async()=>({live:true}))).suppress,true);
  }finally{await f.close();}
});
