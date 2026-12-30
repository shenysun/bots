import {
  ARTIFACT_BRIDGE_CHANNEL,
  ARTIFACT_SELECTION_MAX_CHARS,
  createEmptyArtifactState,
  type ArtifactStateDto,
} from './artifact-state.js';

export const ARTIFACT_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

const HTML_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`;

export interface ArtifactBridgeSrcdocOptions {
  readonly artifactId: string;
  readonly mode: 'interactive' | 'readonly';
  readonly initialSnapshot?: ArtifactStateDto | null;
  readonly nonce?: string;
}

export interface ArtifactBridgeSrcdocResult {
  readonly srcdoc: string;
  readonly nonce: string;
}

/**
 * Serializes a value for safe embedding inside an inline `<script>` block,
 * escaping `<` (including `</script`), U+2028, and U+2029.
 */
export function escapeInlineScriptJson(value: unknown): string {
  const raw = JSON.stringify(value) ?? 'null';
  return raw
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function generateBridgeNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Builds the zero-dependency inline `window.botsState` bridge script injected
 * into sandboxed HTML Artifacts.
 */
export function buildArtifactBridgeScript(params: {
  readonly artifactId: string;
  readonly nonce: string;
  readonly mode: 'interactive' | 'readonly';
  readonly initialSnapshot?: ArtifactStateDto | null;
}): string {
  const config = escapeInlineScriptJson({
    channel: ARTIFACT_BRIDGE_CHANNEL,
    artifactId: params.artifactId,
    nonce: params.nonce,
    mode: params.mode,
    initialSnapshot:
      params.initialSnapshot ?? createEmptyArtifactState(params.artifactId),
  });

  const selectionListener =
    params.mode === 'interactive'
      ? `
var selTimer=null;
var lastSel='';
var sawCollapse=false;
function readSel(){
  var raw='';
  try{
    var s=window.getSelection?window.getSelection():null;
    raw=s?String(s.toString()||''):'';
  }catch(_){raw='';}
  return raw.trim().slice(0,${ARTIFACT_SELECTION_MAX_CHARS});
}
if(typeof document!=='undefined'&&document&&document.addEventListener){
  document.addEventListener('selectionchange',function(){
    if(readSel()===''){sawCollapse=true;}
    if(selTimer!==null){clearTimeout(selTimer);}
    selTimer=setTimeout(function(){
      selTimer=null;
      var next=readSel();
      var collapsed=sawCollapse;
      sawCollapse=false;
      if(next===lastSel&&!(collapsed&&next!==''))return;
      lastSel=next;
      postToHost({channel:C.channel,type:'selection.changed',artifactId:C.artifactId,nonce:C.nonce,text:next});
    },150);
  });
}`
      : '';

  const body = `(function(){
var C=${config};
var snapshot=C.initialSnapshot;
var isReady=false;
var reqSeq=0;
var pending={};
var listeners=[];
var bufferedUpdates=[];
var readyPromise=null;
var resolveReady=null;
function cloneSnap(s){try{return JSON.parse(JSON.stringify(s));}catch(_){return s;}}
function notify(s){
  var copy=cloneSnap(s);
  for(var i=0;i<listeners.length;i++){
    try{listeners[i](copy);}catch(_){}
  }
}
function applySnapshot(s){
  if(!s||typeof s!=='object')return;
  if(snapshot&&typeof snapshot.version==='number'&&typeof s.version==='number'&&s.version<snapshot.version)return;
  snapshot=s;
  if(isReady){notify(s);}else{bufferedUpdates.push(s);}
}
function postToHost(msg){
  if(window.parent&&window.parent!==window){
    window.parent.postMessage(msg,'*');
  }
}
window.addEventListener('message',function(event){
  if(event.source!==window.parent)return;
  var d=event.data;
  if(!d||typeof d!=='object')return;
  if(d.channel!==C.channel||d.artifactId!==C.artifactId||d.nonce!==C.nonce)return;
  if(d.type==='state.init'){
    if(d.snapshot)applySnapshot(d.snapshot);
    if(!isReady){
      isReady=true;
      var flushed=bufferedUpdates.slice();
      bufferedUpdates.length=0;
      if(resolveReady){var r=resolveReady;resolveReady=null;r(cloneSnap(snapshot));}
      for(var i=0;i<flushed.length;i++){notify(flushed[i]);}
    }
    return;
  }
  if(d.type==='state.updated'){
    if(d.snapshot)applySnapshot(d.snapshot);
    return;
  }
  if(d.type==='state.result'&&d.reqId&&pending[d.reqId]){
    var entry=pending[d.reqId];
    delete pending[d.reqId];
    if(d.ok){
      if(d.snapshot)applySnapshot(d.snapshot);
      entry.resolve(cloneSnap(d.snapshot||snapshot));
    }else{
      var err=new Error((d.error&&d.error.message)||'State request failed');
      if(d.error){err.code=d.error.code;err.details=d.error.details;}
      entry.reject(err);
    }
  }
});
function ready(){
  if(readyPromise)return readyPromise;
  if(C.mode==='readonly'){
    isReady=true;
    readyPromise=Promise.resolve(cloneSnap(snapshot));
    return readyPromise;
  }
  readyPromise=new Promise(function(resolve){
    resolveReady=resolve;
    postToHost({channel:C.channel,type:'ready',artifactId:C.artifactId,nonce:C.nonce});
  });
  return readyPromise;
}
function get(){
  if(C.mode==='readonly'){return Promise.resolve(cloneSnap(snapshot));}
  return new Promise(function(resolve,reject){
    var id='r'+(++reqSeq);
    pending[id]={resolve:resolve,reject:reject};
    postToHost({channel:C.channel,type:'state.get',reqId:id,artifactId:C.artifactId,nonce:C.nonce});
  });
}
function patch(patchObj,opts){
  if(C.mode==='readonly'){
    return Promise.reject(new Error('Artifact state is read-only'));
  }
  return new Promise(function(resolve,reject){
    var id='r'+(++reqSeq);
    pending[id]={resolve:resolve,reject:reject};
    var msg={channel:C.channel,type:'state.patch',reqId:id,artifactId:C.artifactId,nonce:C.nonce,patch:patchObj};
    if(opts&&typeof opts.expectedVersion==='number'){msg.expectedVersion=opts.expectedVersion;}
    postToHost(msg);
  });
}
function subscribe(fn){
  if(typeof fn!=='function')return function(){};
  listeners.push(fn);
  return function(){
    var idx=listeners.indexOf(fn);
    if(idx>=0)listeners.splice(idx,1);
  };
}
window.botsState={
  mode:C.mode,
  ready:ready,
  get:get,
  patch:patch,
  subscribe:subscribe
};${selectionListener}
})();`;

  return `<script>${body}</script>`;
}

function injectHeadPayload(html: string, headPayload: string): string {
  const headMatch = /<head(\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}${headPayload}${html.slice(insertAt)}`;
  }

  const htmlTagMatch = /<html(\s[^>]*)?>/i.exec(html);
  if (htmlTagMatch) {
    const insertAt = htmlTagMatch.index + htmlTagMatch[0].length;
    return `${html.slice(0, insertAt)}<head><meta charset="utf-8">${headPayload}</head>${html.slice(insertAt)}`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8">${headPayload}</head><body>${html}</body></html>`;
}

/**
 * Wraps an HTML Artifact for `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`
 * `srcdoc` rendering with a strict zero-network inline CSP meta tag.
 *
 * When `options` is provided, injects the nonce-authenticated `window.botsState`
 * bridge script and returns `{ srcdoc, nonce }`.
 */
export function buildSandboxedHtmlSrcdoc(html: string): string;
export function buildSandboxedHtmlSrcdoc(
  html: string,
  options: ArtifactBridgeSrcdocOptions,
): ArtifactBridgeSrcdocResult;
export function buildSandboxedHtmlSrcdoc(
  html: string,
  options?: ArtifactBridgeSrcdocOptions,
): string | ArtifactBridgeSrcdocResult {
  if (!options) {
    return injectHeadPayload(html, HTML_CSP_META);
  }
  const nonce = options.nonce ?? generateBridgeNonce();
  const bridgeScript = buildArtifactBridgeScript({
    artifactId: options.artifactId,
    nonce,
    mode: options.mode,
    initialSnapshot: options.initialSnapshot,
  });
  return {
    srcdoc: injectHeadPayload(html, `${HTML_CSP_META}${bridgeScript}`),
    nonce,
  };
}
