// CR-01: extend the teacher's existing inventory system, preserving other routes.
const {getDb, transaction, now} = require('./db');
const {UserError} = require('./http');
const {getCount, countLines, addMove, signed} = require('./rules');
const {toId, toIntIn, text, fail} = require('./validate');
const LIMIT = 2;
const STATES = {new:'未盤', need:'待覆盤', recheck:'覆盤中', review:'待核准', done:'已完成', legacy:'舊版結案'};
function migrate() {
  transaction(db => {
    const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map(x=>x.name);
    const add = (t,n,def) => {if (!cols(t).includes(n)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${n} ${def}`);};
    add('counts','workflow_version','INTEGER NOT NULL DEFAULT 2');
    add('count_lines','line_status',"TEXT NOT NULL DEFAULT '未盤'");
    add('count_lines','recheck_user_id','INTEGER REFERENCES users(id)');
    db.exec(`CREATE TABLE IF NOT EXISTS count_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, line_id INTEGER NOT NULL REFERENCES count_lines(id),
      qty INTEGER NOT NULL CHECK(qty BETWEEN 0 AND 99999), reason TEXT,
      user_id INTEGER REFERENCES users(id), created_at TEXT,
      source TEXT NOT NULL CHECK(source IN ('初盤','覆盤','舊版匯入')));
      CREATE TABLE IF NOT EXISTS count_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT, line_id INTEGER NOT NULL REFERENCES count_lines(id),
      attempt_id INTEGER REFERENCES count_attempts(id), reviewer_id INTEGER NOT NULL REFERENCES users(id),
      action TEXT NOT NULL CHECK(action IN ('指派','退回','核准')), reason TEXT NOT NULL,
      assigned_user_id INTEGER REFERENCES users(id), created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_approval_per_line ON count_reviews(line_id) WHERE action='核准';`);
    add('count_lines','accepted_attempt_id','INTEGER REFERENCES count_attempts(id)');
    // Old closed rows have no new approval. Never manufacture review events.
    db.exec(`UPDATE counts SET workflow_version=1 WHERE status='已結案' AND NOT EXISTS (
      SELECT 1 FROM count_lines l WHERE l.count_id=counts.id AND l.line_status='已完成');
      UPDATE count_lines SET line_status='舊版結案' WHERE count_id IN (SELECT id FROM counts WHERE workflow_version=1);
      INSERT INTO count_attempts(line_id,qty,reason,user_id,created_at,source)
      SELECT l.id,l.counted_qty,l.remark,l.counted_by,l.counted_at,'舊版匯入'
      FROM count_lines l JOIN counts c ON c.id=l.count_id
      WHERE c.status='盤點中' AND l.counted_qty IS NOT NULL AND l.line_status='未盤'
      AND NOT EXISTS(SELECT 1 FROM count_attempts a WHERE a.line_id=l.id);
      UPDATE count_lines SET line_status=CASE WHEN abs(counted_qty-(SELECT book_qty FROM items WHERE id=item_id))>2 THEN '待覆盤' ELSE '待核准' END
      WHERE counted_qty IS NOT NULL AND line_status='未盤' AND count_id IN (SELECT id FROM counts WHERE status='盤點中');`);
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail('資料庫外鍵檢查未通過');
  });
}
function line(db,id) {
  const row=db.prepare(`SELECT l.*, c.status AS count_status,c.workflow_version,c.counter_id,c.count_no,i.book_qty,i.item_no
    FROM count_lines l JOIN counts c ON c.id=l.count_id JOIN items i ON i.id=l.item_id WHERE l.id=?`).get(toId(id)||0);
  if (!row) throw new UserError('找不到這個盤點項目',404);
  return row;
}
function checkOpen(l) {if (l.count_status!=='盤點中'||l.workflow_version!==2||l.line_status===STATES.done) fail('此項目已完成或不可操作');}
function mgr(user) {if(user.role!==0) throw new UserError('只有主管可以操作',403);}
function attempts(db,id) {return db.prepare(`SELECT a.*,u.name AS user_name FROM count_attempts a LEFT JOIN users u ON u.id=a.user_id WHERE a.line_id=? ORDER BY a.id`).all(id);}
function reviews(db,id) {return db.prepare(`SELECT r.*,u.name AS reviewer_name,v.name AS assigned_name FROM count_reviews r JOIN users u ON u.id=r.reviewer_id LEFT JOIN users v ON v.id=r.assigned_user_id WHERE r.line_id=? ORDER BY r.id`).all(id);}
function independent(as) {return as.some((a,i)=>a.source==='覆盤' && i>0 && a.user_id!=null && as[i-1].user_id!=null && a.user_id!==as[i-1].user_id);}
function reasonOf(value,required=true) {const s=text(value); if(s.length>100 || (required&&!s)) fail('請填寫 1 至 100 字理由'); return s;}
function enter({params,body,user}) {return transaction(db=>{
  const l=line(db,params.id); checkOpen(l);
  let source;
  if(l.line_status===STATES.new && (user.role===0||user.id===l.counter_id)) source='初盤';
  else if(l.line_status===STATES.recheck && user.role===1 && user.id===l.recheck_user_id) source='覆盤';
  else fail('目前狀態或權限不允許輸入');
  const qty=toIntIn(body.counted_qty,0,99999); if(qty===null) fail('實盤數量須為 0 到 99999 的整數');
  const diff=qty-l.book_qty, reason=reasonOf(body.remark,user.role!==0||diff!==0), t=now();
  db.prepare('INSERT INTO count_attempts(line_id,qty,reason,user_id,created_at,source) VALUES(?,?,?,?,?,?)').run(l.id,qty,reason||null,user.id,t,source);
  const next=source==='初盤'&&Math.abs(diff)>LIMIT?STATES.need:STATES.review;
  db.prepare('UPDATE count_lines SET counted_qty=?,remark=?,counted_by=?,counted_at=?,line_status=?,recheck_user_id=NULL WHERE id=?').run(qty,reason||null,user.id,t,next,l.id);
  return {message:user.role===0?`${l.item_no} 已保存${source}：盤差 ${signed(diff)}，${next}`:`${l.item_no} 已成功提交${source}`};
});}
function assign({params,body,user}) {mgr(user); return transaction(db=>{
  const l=line(db,params.id); checkOpen(l);
  if(![STATES.need,STATES.review,STATES.recheck].includes(l.line_status)) fail('此狀態不可指派或退回');
  const as=attempts(db,l.id); if(!as.length) fail('尚未初盤');
  const target=db.prepare('SELECT id,role,is_active FROM users WHERE id=?').get(toId(body.assigned_user_id)||0);
  if(!target || target.role!==1 || target.is_active!==1 || target.id===as.at(-1).user_id) fail('須指派啟用且不同於上次盤點者的倉管人員');
  const reason=reasonOf(body.reason), action=l.line_status===STATES.review?'退回':'指派';
  db.prepare('INSERT INTO count_reviews(line_id,reviewer_id,action,reason,assigned_user_id,created_at) VALUES(?,?,?,?,?,?)').run(l.id,user.id,action,reason,target.id,now());
  db.prepare('UPDATE count_lines SET line_status=?,recheck_user_id=? WHERE id=?').run(STATES.recheck,target.id,l.id);
  return {message:`${l.item_no} 已${action}，等待覆盤`};
});}
function approve({params,body,user}) {mgr(user);return transaction(db=>{
  const l=line(db,params.id);checkOpen(l); if(l.line_status!==STATES.review) fail('只有待核准項目可以核准');
  const as=attempts(db,l.id);
  if(as.some(a=>a.user_id===user.id)) fail('不可核准自己曾盤點的項目');
  const accepted=as.find(a=>a.id===toId(body.attempt_id));if(!accepted) fail('請選擇本項目的盤點歷程');
  const diff=accepted.qty-l.book_qty;
  if(Math.abs(diff)>LIMIT&&!independent(as)) fail('當下盤差超過2，須先指派獨立覆盤');
  if(diff!==0&&!text(accepted.reason)) fail('採用的歷程缺少差異原因，請退回重數');
  const reason=reasonOf(body.reason), t=now();
  db.prepare('INSERT INTO count_reviews(line_id,attempt_id,reviewer_id,action,reason,created_at) VALUES(?,?,?,?,?,?)').run(l.id,accepted.id,user.id,'核准',reason,t);
  if(diff!==0) addMove(db,{itemId:l.item_id,type:'盤點調整',change:diff,note:`${l.count_no} 盤點調整：${reason}`,countId:l.count_id,userId:user.id,time:t});
  db.prepare('UPDATE count_lines SET counted_qty=?,remark=?,counted_by=?,counted_at=?,line_status=?,accepted_attempt_id=?,recheck_user_id=NULL WHERE id=?').run(accepted.qty,accepted.reason,accepted.user_id,accepted.created_at,STATES.done,accepted.id,l.id);
  return {message:`${l.item_no} 核准完成，盤點調整 ${signed(diff)}`};
});}
function close({params,user}) {mgr(user);return transaction(db=>{
  const c=getCount(db,toId(params.id)); if(c.status!=='盤點中') fail('已結案');
  const left=db.prepare("SELECT count(*) AS n FROM count_lines WHERE count_id=? AND line_status<>'已完成'").get(c.id).n;
  if(left) fail(`還有 ${left} 項未完成，不能結案`);
  db.prepare("UPDATE counts SET status='已結案',closed_by=?,closed_at=? WHERE id=?").run(user.id,now(),c.id);
  return {message:`已結案 ${c.count_no}（不重複調帳）`};
});}
function list(original,ctx) {const result=original(ctx),db=getDb(); for(const c of result.rows){c.completed_count=db.prepare("SELECT count(*) AS n FROM count_lines WHERE count_id=? AND line_status='已完成'").get(c.id).n;}return result;}
function detail(original,ctx) {
  const result=original(ctx), db=getDb(), c=result.count; const open=c.status==='盤點中'&&c.workflow_version===2;
  result.count.completed_count=0;
  for(const l of result.lines){
    l.attempts=attempts(db,l.id); l.reviews=reviews(db,l.id);
    l.can_enter=open&&((l.line_status===STATES.new&&(ctx.user.role===0||ctx.user.id===c.counter_id))||(l.line_status===STATES.recheck&&ctx.user.role===1&&ctx.user.id===l.recheck_user_id));
    l.can_assign=open&&ctx.user.role===0&&[STATES.need,STATES.review,STATES.recheck].includes(l.line_status);
    l.can_approve=open&&ctx.user.role===0&&l.line_status===STATES.review&&!l.attempts.some(a=>a.user_id===ctx.user.id);
    if(l.line_status===STATES.done){result.count.completed_count++; const move=db.prepare("SELECT qty_change FROM stock_moves WHERE count_id=? AND item_id=? AND move_type='盤點調整'").get(c.id,l.item_id); l.diff=move?.qty_change||0;l.book=l.counted_qty-l.diff;}
  }
  result.count.gain_count=result.lines.filter(x=>x.diff>0).length; result.count.loss_count=result.lines.filter(x=>x.diff<0).length;
  result.can_close=open&&ctx.user.role===0&&result.count.completed_count===c.line_count;
  result.manager=ctx.user.role===0;
  result.staff=result.manager?db.prepare('SELECT id,emp_no,name FROM users WHERE role=1 AND is_active=1 ORDER BY emp_no').all():[];
  // Blind counting: protect unfinished count data from non-managers.
  if (!result.manager) {
    const hidden = new Set(db.prepare(`
      SELECT DISTINCT l.item_id
      FROM count_lines l
      JOIN counts c ON c.id = l.count_id
      WHERE c.status = '盤點中'
        AND c.workflow_version = 2
        AND l.line_status <> '已完成'
    `).all().map(r => r.item_id));

    if (open || result.lines.some(l => hidden.has(l.item_id))) {
      result.count.gain_count = null;
      result.count.loss_count = null;
    }

    for (const l of result.lines) {
      if ((open && l.line_status !== STATES.done) || hidden.has(l.item_id)) {
        l.blind = true;
        l.book = null;
        l.diff = null;
        l.counted_qty = null;
        l.remark = null;
        l.counted_by = null;
        l.counted_by_name = null;
        l.counted_at = null;
        l.accepted_attempt_id = null;
        l.attempts = [];
        l.reviews = [];
        if ([STATES.need, STATES.review].includes(l.line_status)) {
          l.line_status = '已提交，待主管處理';
        }
      }
    }
  }
  return result;
}
function wrap(routes){
  const replacements={ 'GET /api/counts':o=>ctx=>list(o,ctx), 'GET /api/counts/:id':o=>ctx=>detail(o,ctx), 'PUT /api/count-lines/:id':()=>enter,'PUT /api/counts/:id/close':()=>close};
  const out=routes.map(r=>{const f=replacements[r.method+' '+r.path]; return f?{...r,handler:f(r.handler)}:r;});
  return [...out,{method:'PUT',path:'/api/count-lines/:id/assign',access:'manager',handler:assign},{method:'PUT',path:'/api/count-lines/:id/approve',access:'manager',handler:approve}];
}
module.exports={migrate,wrap,enter,assign,approve,close};
