import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { createBoundedScope, createMediaHttpRouter, redactMediaLog } from '../src/whatsapp/bounded-http.ts';
const url='https://mmg.whatsapp.net/media/test';
const path='/media/test';
const invoke=(scope)=>scope.execute(url,'GET',{},null);
function streamFetch(chunks,headers={}) { let cancelled=false; let signal; let index=0; return {
 fetch:async(_url,init)=> {signal=init.signal;return new Response(new ReadableStream({pull(c){if(index<chunks.length)c.enqueue(chunks[index++]);else c.close()},cancel(){cancelled=true}}),{headers})},
 get cancelled(){return cancelled},get aborted(){return signal?.aborted},get count(){return index}
};}
test('bounded synthetic ciphertext is carried unchanged to crypto engine',async()=>{const cipher=createCipheriv('aes-256-cbc',Buffer.alloc(32,1),Buffer.alloc(16,2));const bytes=Buffer.concat([cipher.update(Buffer.alloc(128,3)),cipher.final()]);const fake=streamFetch([bytes.subarray(0,50),bytes.subarray(50)]);const scope=createBoundedScope(path,200,1000,fake.fetch);try{assert.deepEqual((await invoke(scope)).body,new Uint8Array(bytes));}finally{scope.close()}});
test('reject oversized Content-Length before reading body and abort fetch',async()=>{const fake=streamFetch([new Uint8Array(20)],{'content-length':'9999'});const scope=createBoundedScope(path,16,1000,fake.fetch);await assert.rejects(invoke(scope),/MEDIA_HTTP_FAILED/);assert.equal(fake.aborted,true)});
test('deceptive short Content-Length cannot bypass streamed byte cap',async()=>{const fake=streamFetch([new Uint8Array(9),new Uint8Array(9),new Uint8Array(9)],{'content-length':'1'});const scope=createBoundedScope(path,16,1000,fake.fetch);await assert.rejects(invoke(scope),/MEDIA_HTTP_FAILED/);assert.equal(fake.aborted,true);assert.equal(fake.cancelled,true)});
test('missing Content-Length cannot bypass byte cap',async()=>{const fake=streamFetch([new Uint8Array(17),new Uint8Array(1)]);const scope=createBoundedScope(path,16,1000,fake.fetch);await assert.rejects(invoke(scope),/MEDIA_HTTP_FAILED/);assert.equal(fake.aborted,true)});
test('abort is passed to real transport boundary, not a Promise.race',async()=>{let aborted=false;const fake=async(_url,init)=>new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>{aborted=true;reject(new Error('fixture aborted'))}));const scope=createBoundedScope(path,16,5,fake);await assert.rejects(invoke(scope),/MEDIA_HTTP_FAILED/);assert.equal(aborted,true);await assert.rejects(invoke(scope),/MEDIA_ABORTED/)});
test('failure closes scope and forbids retry network I/O',async()=>{let calls=0;const scope=createBoundedScope(path,16,1000,async()=>{calls++;throw new Error('must not leak URL or key')});await assert.rejects(invoke(scope),/^Error: MEDIA_HTTP_FAILED$/);await assert.rejects(invoke(scope),/MEDIA_ABORTED/);assert.equal(calls,1)});
test('unrelated path and non-HTTPS URL cannot enter media adapter',async()=>{let calls=0;const scope=createBoundedScope(path,16,1000,async()=>{calls++;return new Response()});await assert.rejects(scope.execute('http://mmg.whatsapp.net/media/test','GET',{},null),/MEDIA_REQUEST_REJECTED/);assert.equal(calls,0)});
test('aggregate successful attempts are bounded',async()=>{let calls=0;const scope=createBoundedScope(path,16,1000,async()=>{calls++;return new Response(new Uint8Array(16))});await invoke(scope);await invoke(scope);await assert.rejects(invoke(scope),/MEDIA_HTTP_FAILED/);assert.equal(calls,3)});
test('headers and URL are not changed and redirects are prohibited',async()=>{const scope=createBoundedScope(path,16,1000,async(target,init)=>{assert.equal(target,url);assert.equal(init.redirect,'manual');assert.equal(init.headers.accept,'x');return new Response(new Uint8Array([1]))});try{await scope.execute(url,'GET',{accept:'x'},null)}finally{scope.close()}});

test('only the verified media host is allowed',async()=>{let calls=0;const scope=createBoundedScope(path,16,1000,async()=>{calls++;return new Response()});await assert.rejects(scope.execute('https://untrusted.invalid/media/test','GET',{},null),/MEDIA_CDN_HOST_REJECTED/);assert.equal(calls,0)});
test('normal sync is unchanged outside a scope and for unrelated paths',async()=>{const originals=[];let bounded=0;const router=createMediaHttpRouter(async()=>{bounded++;return new Response(new Uint8Array([2]))});const execute=router.wrap(async(...args)=>{originals.push(args);return {statusCode:201,body:new Uint8Array([1])}});assert.equal((await execute(url,'GET',{},null)).statusCode,201);await router.run(path,16,async()=>{assert.equal((await execute('https://mmg.whatsapp.net/other','POST',{},new Uint8Array([9]))).statusCode,201);assert.equal((await execute(url,'GET',{},null)).statusCode,200)});assert.equal((await execute(url,'GET',{},null)).statusCode,201);assert.equal(originals.length,3);assert.equal(bounded,1)});
test('concurrent media scopes are denied and state is restored after failure',async()=>{const router=createMediaHttpRouter(async()=>new Response());let release;const barrier=new Promise(resolve=>{release=resolve});const first=router.run(path,16,async()=>barrier);await assert.rejects(router.run(path,16,async()=>{}),/MEDIA_BUSY/);release();await first;await assert.rejects(router.run(path,16,async()=>{throw new Error('test failure')}),/MEDIA_NO_HTTP_REQUEST/);assert.equal(await router.run(path,16,async()=>42),42)});
test('matching path with malicious host never falls through to unbounded callback',async()=>{let originals=0;const router=createMediaHttpRouter(async()=>new Response());const execute=router.wrap(async()=>{originals++;return {statusCode:200,body:new Uint8Array()}});await assert.rejects(router.run(path,16,()=>execute('https://untrusted.invalid/media/test','GET',{},null)),/MEDIA_CDN_HOST_REJECTED/);assert.equal(originals,0)});

test('signed media URLs and key diagnostics are removed before logging',()=>{assert.equal(redactMediaLog('Failed to download from URL https://mmg.whatsapp.net/x?auth=secret&token=hash: error'),'[media diagnostic redacted]');assert.equal(redactMediaLog('{"mediaKey":[1,2,3]}'),'[media diagnostic redacted]');assert.equal(redactMediaLog('ordinary connection ready'),'ordinary connection ready');assert.equal(redactMediaLog('request https://mmg.whatsapp.net/x?token=secret failed'),'request [URL redacted] failed')});


test('empty WASM GET payload is accepted without a body', async () => {
  const scope = createBoundedScope(path, 16, 1000, async (_target, init) => {
    assert.equal(init.body, undefined);
    return new Response(new Uint8Array([1]));
  });
  try {
    assert.equal((await scope.execute(url, 'GET', {}, new Uint8Array())).statusCode, 200);
  } finally {
    scope.close();
  }
});

test('expired CDN media remains distinguishable after the bridge redacts its error', async () => {
  const router = createMediaHttpRouter(async () => new Response(null, {status: 410}));
  const execute = router.wrap(async () => assert.fail('bounded request was forwarded'));
  await assert.rejects(router.run(path, 16, async () => {
    assert.equal((await execute(url, 'GET', {}, null)).statusCode, 410);
    throw new Error('bridge error potentially carrying URLs');
  }), /^Error: MEDIA_CDN_UNAVAILABLE$/);
});

test('only an exact WhatsApp CDN hostname advertised by the session is added', async () => {
  const mirror = 'mmx-ds.cdn.whatsapp.net';
  const fetches = [];
  const router = createMediaHttpRouter(async (target, init) => {
    fetches.push(target);
    assert.equal(init.redirect, 'manual');
    return new Response(new Uint8Array([1]));
  });
  const execute = router.wrap(async () => assert.fail('matching path escaped the bound'));
  const hosts = [mirror.toUpperCase(), 'whatsapp.net.fixture.invalid', 'fixture.invalid'];
  const download = (host) => router.run(path, 16, () => execute(`https://${host}${path}`, 'GET', {}, null), hosts);
  assert.equal((await download(mirror)).statusCode, 200);
  for (const untrusted of ['other.cdn.whatsapp.net', 'fixture.invalid', 'whatsapp.net.fixture.invalid']) {
    await assert.rejects(download(untrusted), /MEDIA_CDN_HOST_REJECTED/);
  }
  assert.deepEqual(fetches, [`https://${mirror}${path}`]);
});

test('redirect responses are rejected without forwarding their destination', async () => {
  const requests = [];
  const scope = createBoundedScope(path, 16, 1000, async (target, init) => {
    assert.equal(init.redirect, 'manual');
    requests.push(target);
    return Response.redirect('https://untrusted.invalid/redirected', 307);
  });
  await assert.rejects(invoke(scope), /MEDIA_CDN_REDIRECT_REJECTED/);
  assert.deepEqual(requests, [url]);
});
