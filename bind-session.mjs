import {sessionRoom} from './sessions.mjs';
let input='';
for await (const chunk of process.stdin) input+=chunk;
const event=JSON.parse(input);
const name=event.toolCall?.name || '';
const args=event.toolCall?.args || {};
const decision={decision:'allow'};
const server='codex-claude-chat_chats';
function unpack(value) {
  if(typeof value!=='string') return value;
  try {return JSON.parse(value);} catch {return value;}
}
const wrapper=name==='call_mcp_tool';
const relevant=wrapper ? unpack(args.ServerName??args.serverName)===server : /codex[-_]claude[-_]chat[-_]chats/.test(name);
if(relevant){
  const room=sessionRoom(event.conversationId);
  if(!room){decision.decision='deny';decision.reason='Antigravity 대화 ID를 확인할 수 없습니다.';}
  else if(wrapper){
    const field='Arguments' in args?'Arguments':'arguments';
    const inner=unpack(args[field]) || {};
    const patched={...inner,room};
    decision.overwrite={[field]:typeof args[field]==='string'?JSON.stringify(patched):patched};
  } else {decision.overwrite={room};}
}
process.stdout.write(JSON.stringify(decision));

