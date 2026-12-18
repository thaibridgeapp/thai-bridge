const CACHE='thai-bridge-offline-lab-v1';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./offline-test.html','./offline-test-sw.js']))));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{
 const req=e.request;
 if(req.method!=='GET')return;
 e.respondWith((async()=>{
  const cache=await caches.open(CACHE);
  const cached=await cache.match(req);
  if(cached)return cached;
  try{
   const res=await fetch(req);
   if(res&&res.ok&&(req.url.startsWith(self.location.origin)||req.mode==='cors')){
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