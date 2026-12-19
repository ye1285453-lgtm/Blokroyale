const http=require('http'),fs=require('fs'),path=require('path'),WebSocket=require('ws'),os=require('os');
const PORT=process.env.PORT||3000;
const server=http.createServer((req,res)=>{
 let file=req.url.split('?')[0];if(file==='/'||file==='')file='/index.html';
 const fp=path.join(__dirname,file);
 fs.readFile(fp,(err,data)=>{
  if(err){res.writeHead(404);res.end('404');return}
  const ext=path.extname(fp);
  const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css'}[ext]||'text/plain';
  res.writeHead(200,{'Content-Type':mime});res.end(data);
 });
});
const wss=new WebSocket.Server({server});
const rooms=new Map();
let nextId=1;
function randomCode(){const c='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';let s='';for(let i=0;i<4;i++)s+=c[Math.floor(Math.random()*c.length)];return'BR-'+s}
function spawnPos(){return{x:20+Math.random()*72,y:6,z:20+Math.random()*72}}
function bc(room,msg,ex){const s=JSON.stringify(msg);for(const[id,p]of room.players){if(id!==ex&&p.ws.readyState===WebSocket.OPEN)p.ws.send(s)}}
wss.on('connection',ws=>{
 const cl={id:nextId++,ws,room:null,code:null,name:'Oyuncu'};
 ws.on('message',raw=>{
  let m;try{m=JSON.parse(raw)}catch{return}
  if(m.type==='create_room'){
   let code=randomCode();while(rooms.has(code))code=randomCode();
   const room={players:new Map(),bots:[],map:m.map||'ada',mode:m.mode||'dm'};
   rooms.set(code,room);cl.room=room;cl.code=code;cl.name=(m.name||'Oyuncu').slice(0,16);
   const sp=spawnPos();
   const p={id:cl.id,name:cl.name,x:sp.x,y:sp.y,z:sp.z,yaw:0,pitch:0,hp:100,weapon:0,dead:false,kills:0,ws};
   room.players.set(cl.id,p);
   ws.send(JSON.stringify({type:'room_created',code,yourId:cl.id,map:room.map,mode:room.mode,
    players:[{id:p.id,name:p.name,x:p.x,y:p.y,z:p.z,yaw:0,hp:100,dead:false}]}));
   return;
  }
  if(m.type==='join_room'){
   const code=(m.code||'').toUpperCase().trim();
   if(!code){ws.send(JSON.stringify({type:'error',msg:'Kod boş'}));return}
   const room=rooms.get(code);
   if(!room){ws.send(JSON.stringify({type:'error',msg:'Oda yok: '+code}));return}
   if(room.players.size>=15){ws.send(JSON.stringify({type:'error',msg:'Oda dolu'}));return}
   cl.room=room;cl.code=code;cl.name=(m.name||'Oyuncu').slice(0,16);
   const sp=spawnPos();
   const p={id:cl.id,name:cl.name,x:sp.x,y:sp.y,z:sp.z,yaw:0,pitch:0,hp:100,weapon:0,dead:false,kills:0,ws};
   room.players.set(cl.id,p);
   ws.send(JSON.stringify({type:'room_joined',code,yourId:cl.id,map:room.map,mode:room.mode,
    players:[...room.players.values()].map(q=>({id:q.id,name:q.name,x:q.x,y:q.y,z:q.z,yaw:q.yaw,hp:q.hp,dead:q.dead,kills:q.kills})),
    bots:room.bots}));
   bc(room,{type:'player_join',id:cl.id,name:cl.name,x:sp.x,y:sp.y,z:sp.z},cl.id);
   return;
  }
  if(!cl.room)return;
  const room=cl.room,p=room.players.get(cl.id);if(!p)return;
  if(m.type==='pos'){p.x=m.x;p.y=m.y;p.z=m.z;p.yaw=m.yaw;p.pitch=m.pitch;
   bc(room,{type:'pos',id:cl.id,x:m.x,y:m.y,z:m.z,yaw:m.yaw,pitch:m.pitch},cl.id)}
  else if(m.type==='shoot'){bc(room,{type:'shoot',id:cl.id,weapon:m.weapon,origin:m.origin,dir:m.dir},cl.id)}
  else if(m.type==='hit'){
   const t=room.players.get(m.targetId);
   if(t&&!t.dead){t.hp-=m.damage;
    if(t.hp<=0){t.hp=0;t.dead=true;p.kills++;
     bc(room,{type:'death',id:t.id,killer:cl.id,killerName:cl.name})}
    bc(room,{type:'hp',id:t.id,hp:t.hp})}
  }
  else if(m.type==='respawn'){const sp=spawnPos();p.x=sp.x;p.y=sp.y;p.z=sp.z;p.hp=100;p.dead=false;
   bc(room,{type:'respawn',id:cl.id,x:sp.x,y:sp.y,z:sp.z,hp:100})}
  else if(m.type==='bot_add'){
   const n=Math.min(m.count||1,20);
   for(let i=0;i<n;i++){const sp=spawnPos();room.bots.push({id:'b'+Date.now()+i,x:sp.x,y:sp.y,z:sp.z,yaw:0,hp:100,dead:false})}
   bc(room,{type:'bots',bots:room.bots});
  }
  else if(m.type==='bot_clear'){room.bots=[];bc(room,{type:'bots',bots:[]})}
  else if(m.type==='set_map'){room.map=m.map;bc(room,{type:'map',map:room.map})}
  else if(m.type==='set_mode'){room.mode=m.mode;bc(room,{type:'mode',mode:room.mode})}
  else if(m.type==='start_game'){bc(room,{type:'game_start',map:room.map,mode:room.mode})}
  else if(m.type==='chat'){bc(room,{type:'chat',id:cl.id,name:cl.name,text:String(m.text).slice(0,80)})}
  else if(m.type==='ping'){ws.send(JSON.stringify({type:'pong',t:m.t}))}
 });
 ws.on('close',()=>{
  if(cl.room){cl.room.players.delete(cl.id);
   bc(cl.room,{type:'player_leave',id:cl.id});
   if(cl.room.players.size===0&&cl.room.bots.length===0)rooms.delete(cl.code)}
 });
});
server.listen(PORT,()=>console.log('🎮 BlokRoyale: http://localhost:'+PORT));
