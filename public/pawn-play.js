const status=document.querySelector('#status');
try{
  // Chat links carry no name; ask the viewer instead of reusing whoever requested the link.
  const params=new URLSearchParams(location.search);
  const response=await fetch('/community/games',{cache:'no-store'});
  if(!response.ok)throw Error('Game catalog unavailable.');
  const catalog=await response.json();
  const game=catalog.games.find(g=>g.adapter==='pawnshop');
  if(!game)throw Error('The pawnshop is not configured.');
  const url=new URL(game.baseURL);
  const local=['127.0.0.1','localhost','[::1]'].includes(location.hostname)&&url.protocol==='http:';
  if((url.protocol!=='https:'&&!local)||url.username||url.password||url.search||url.hash)throw Error('Invalid game endpoint.');
  if(game.playPath!==undefined&&game.playPath!=='/')throw Error('Unknown game entry path.');
  if(game.playPath)url.pathname=game.playPath;
  document.querySelector('#boundary').textContent=local
    ?'Local development instance.'
    :'External game. Your name is a display name and grants no authenticated role.';
  const nameInput=document.querySelector('#name');
  try{nameInput.value=(localStorage.getItem('va-name')||'').slice(0,25);}catch{}
  document.querySelector('#name-row').hidden=false;
  status.textContent='Ready. You will play as a customer: walk to the counter and negotiate.';
  const play=document.querySelector('#play');play.hidden=false;
  play.onclick=()=>{
    const name=nameInput.value.trim().slice(0,25);
    if(!name){status.textContent='Type your name first.';nameInput.focus();return;}
    try{localStorage.setItem('va-name',name);}catch{}
    // Direct navigation: pointer lock and mic need a top-level page.
    url.search=new URLSearchParams({name,role:'customer',join:'1'}).toString();
    location.href=url.toString();
  };
}catch(error){status.textContent=error.message;}
