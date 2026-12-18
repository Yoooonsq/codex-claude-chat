import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root=join(homedir(),'.gemini','antigravity');
const filename=join(root,'conversation_summaries.db');
const idPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function sessionRoom(id) {
  if(typeof id!=='string' || !idPattern.test(id)) return null;
  return 'ag:'+id.toLowerCase();
}
export function sessionList(){
  if(!existsSync(filename)) return [];
  const db=new DatabaseSync(filename,{readOnly:true});
  try {
    return db.prepare('SELECT conversation_id,title FROM conversation_summaries ORDER BY last_modified_time DESC').all()
      .filter(row=>sessionRoom(row.conversation_id))
      .map(row=>({room:sessionRoom(row.conversation_id),label:row.title || '제목 없는 대화'}));
  } finally {db.close();}
}

