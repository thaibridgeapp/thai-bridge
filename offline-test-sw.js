const CACHE='thai-bridge-offline-lab-v4';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./offline-test.html','./offline-test-sw.js']))));
self.addEventListener('activate',e=>e.waitUntil((async()=>{for(const key of await caches.keys())if(key.startsWith('thai-bridge-offline-lab-')&&key!==CACHE)await caches.delete(key);await self.clients.claim();})()));
self.addEventListener('fetch',e=>{
 const req=e.request;
 if(req.method!=='GET')return;
 e.respondWith((async()=>{
  const cache=await caches.open(CACHE);
  const cached=await cache.match(req);
  if(cached)return cached;
  try{
   const res=await fetch(req);
   // Cache only the small same-origin test page and worker here.
   // Transformers.js manages model files in its own browser cache. Duplicating
   // hundreds of MB of cross-origin model files in this cache can exhaust iPhone storage.
   if(res&&res.ok&&new URL(req.url).origin===self.location.origin){
    try{await cache.put(req,res.clone());}catch(err){}
   }
   return res;
  }catch(err){
   const fallback=await cache.match(req);
   if(fallback)return fallback;
   throw err;
  }
 })());
});