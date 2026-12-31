const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { SUMMARY_HEAD } = require("./lib/visible-text.js");

const sid = "11111111-0000-4000-8000-000000000001";
const next = "22222222-0000-4000-8000-000000000002";
function fixture(t, host) {
  const home = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "continue-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codex = host === "codex";
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000", [codex ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: sid };
  const dir = path.join(home, ".claude", "projects", "-fixture");
  const source = codex ? path.join(env.CODEX_HOME, "sessions") : dir;
  fs.mkdirSync(source, { recursive: true });
  const script = (name, ...args) => execFileSync(process.execPath, [path.join(__dirname, name), ...args],
    { env, encoding: "utf8", maxBuffer: 4 << 20 });
  const create = (id, rounds, used, size = 0, pairs = 0, requests) => {
    const file = path.join(source, (codex ? "rollout-" : "") + id + ".jsonl");
    let time = Date.parse("2026-12-31T09:31:07Z") - rounds * 60000;
    const rows = [];
    const add = obj => rows.push({ timestamp: new Date(time).toISOString(), ...obj });
    if (codex) add({ type: "session_meta", payload: { id, cwd: "/fixture", source: "cli" } });
    const item = (role, text) => ({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
    function say(role, text, extra = {}) {
      add(codex ? { type: "response_item", payload: item(role, text) } :
        { type: role, sessionId: id, message: { role, content: text, ...extra } });
    }
    for (let i = 1; i <= rounds; i++) {
      for (let j = 0; j < pairs - (pairs === 249 && i === 1 ? 1 : 0); j++) {
        say("user", "Task " + i + "-" + j + " check this change");
        if (pairs !== 249 || i !== 1 || j !== 0) say("assistant", "Status " + j + " " + "work log ".repeat(80) + "done");
      }
      if (i === rounds && requests !== undefined) {
        for (let k = 1; k <= requests; k++) say("user", "Final " + k);
      } else say("user", "Directive " + i + " preserve " + "q".repeat(size) + " USER_END_" + i);
      say("assistant", "Old reply " + i + " " + "r".repeat(size || 240) + " END_" + i);
      time += 60000;
      const summary = SUMMARY_HEAD + "\nRESULT_" + i;
      if (codex) {
        add({ type: "compacted", payload: { message: summary, replacement_history: [item("user", "Directive 20 preserve")] } });
        add({ type: "event_msg", payload: { type: "context_compacted" } });
        say("developer", SUMMARY_HEAD + "\nDirective 17 preserve");
      } else {
        add({ type: "system", subtype: "compact_boundary", sessionId: id, compactMetadata: { trigger: i % 2 ? "manual" : "auto" } });
        say("user", summary, { isCompactSummary: true });
      }
    }
    time += 240000;
    say("user", "Latest typed " + id);
    if (codex) say("user", "Latest queued");
    else add({ type: "attachment", sessionId: id, attachment: { type: "queued_command", commandMode: "prompt", prompt: "Latest queued" } });
    say("assistant", "Latest answer", { id: "answer", usage: { input_tokens: used }, model: "fixture" });
    if (codex) add({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 400000,
      last_token_usage: { input_tokens: used, total_tokens: used } } } });
    fs.writeFileSync(file, rows.map(JSON.stringify).join("\n") + "\n");
    return file;
  };
  return { create, env, home, script, list: () => JSON.parse(script("list-sessions.js", dir, "--source", host,
    "--current-source", host, "--cwd", "/fixture")),
    render: (target, ...flags) => script("restore.js", target, ...flags) };
}

for (const host of ["claude", "codex"]) {
  test(host + " four minutes after boundary 20, choose the preceding span, an older span or a time", t => {
    const f = fixture(t, host);
    const file = f.create(sid, 20, 0, 700, 5);
    const out = f.render(file, "--before-boundary");
    assert.doesNotMatch(out, /Latest typed|Directive 19 |Task 19-|RESULT_18/);
    assert.match(out, /Task 20-0/);
    assert.match(out, /RESULT_19/);
    assert.ok(out.includes("Directive 20 preserve " + "q".repeat(700) + " USER_END_20"));
    assert.ok(out.includes("Old reply 20 " + "r".repeat(700) + " END_20"));
    assert.ok(out.includes(file));
    const list = f.list().find(x => x.isCurrent);
    assert.equal(list.spans.length, 21);
    const older = f.render(file, "--span", "4,6");
    assert.match(older, /Directive 4 /);
    assert.match(older, /Directive 6 /);
    assert.doesNotMatch(older, /Directive 5 |Directive 7 /);
    const since = f.render(file, "--since", "2026-12-31T09:29:07Z");
    assert.match(since, /Directive 19 /);
    assert.doesNotMatch(since, /Directive 18 /);
    assert.match(since, /Latest queued/);
  });

  test(host + " dense 20 spans select just the last completed segment", t => {
    const f = fixture(t, host);
    const file = f.create(sid, 20, 232000, 0, 249);
    const text = f.render(file, "--before-boundary");
    console.log(host, "dense chars", text.length, "tokens", require("./lib/compact-rules").estimateTokens(text));
    assert.equal((text.match(/Task 20-/g) || []).length, 249);
    assert.doesNotMatch(text, /Task 19-|Latest typed/);
    assert.match(text, /RESULT_19/);
  });

  test(host + " five requests across earlier spans, shorter starts for fill only", t => {
    const f = fixture(t, host);
    const previous = f.create(sid, 20, 232000, 700);
    const out = f.render(previous, "--before-boundary");
    assert.match(out, /Directive 16 /);
    assert.doesNotMatch(out, /Directive 15 |USER_END_19|END_19/);
    assert.match(out, /USER_END_20/);
    assert.match(out, /Old reply 19 r{87}…/);
    const running = f.create(next, 0, 3000);
    f.env[host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"] = next;
    const past = f.render(previous);
    assert.match(past, /Latest typed/);
    assert.match(past, /Latest queued/);
    assert.match(past, /Directive 18 /);
    assert.doesNotMatch(past, /Directive 17 /);
    assert.match(f.render(running), /Latest typed/);
    assert.doesNotMatch(f.render(running, "--before-boundary"), /Latest typed/);
    assert.equal(f.list().find(x => x.isCurrent)?.hasContextLoss, false);
  });

  for (const count of [0, 3, 5]) test(host + " fill only missing turns for " + count + " current requests", t => {
    const f = fixture(t, host);
    const out = f.render(f.create(sid, 20, 232000, 0, 0, count), "--before-boundary");
    assert.equal((out.match(/Directive \d+ preserve/g) || []).length, 5 - count);
    assert.equal((out.match(/Final \d+/g) || []).length, count);
    assert.match(out, /Old reply 20/);
  });

  test(host + " handoff checks both hosts, manual selection, automatic ledger and legacy time", t => {
    const f = fixture(t, host);
    const writer = f.create(sid, 0, 3000);
    const dir = path.join(f.home, ".claude", "super-token-saver-data", "-fixture");
    fs.mkdirSync(dir, { recursive: true });
    const handoff = path.join(dir, "handoff.md");
    const draft = path.join(f.home, "draft.md");
    fs.writeFileSync(draft, "PRIVATE_HANDOFF");
    f.script("lib/handoff.js", host, draft, handoff);
    assert.ok(fs.readFileSync(handoff, "utf8").includes(sid));
    const live = f.create(next, 0, 3000);
    f.env[host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"] = next;
    const manual = target => f.render(target, "--running-id", next);
    const automatic = () => f.script("restore-ledger.js", live, "--append");
    assert.match(manual(writer), /PRIVATE_HANDOFF/);
    assert.match(automatic(), /PRIVATE_HANDOFF/);
    const other = path.join(f.home, host === "codex" ? ".claude/projects/-fixture" : ".codex/sessions");
    fs.mkdirSync(other, { recursive: true });
    const id = "33333333-0000-4000-8000-000000000003";
    const file = path.join(other, (host === "codex" ? "" : "rollout-") + id + ".jsonl");
    const add = oneShot => fs.writeFileSync(file, (host === "codex"
      ? [{ type: "user", sessionId: id, entrypoint: oneShot ? "sdk-cli" : "cli", message: { content: "Other session" } }]
      : [{ type: "session_meta", payload: { id, cwd: "/fixture", source: oneShot ? "exec" : "cli" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Other session" }] } }]
    ).map(JSON.stringify).join("\n") + "\n");
    add(true);
    assert.match(manual(writer), /PRIVATE_HANDOFF/);
    add(false);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    for (const out of [manual(writer), manual(file), automatic()]) {
      assert.doesNotMatch(out, /PRIVATE_HANDOFF/);
      assert.match(out, /Handoff ignored/);
    }
    fs.writeFileSync(handoff, "LEGACY_HANDOFF");
    assert.doesNotMatch(manual(file), /LEGACY_HANDOFF/);
    fs.utimesSync(handoff, new Date(), new Date(Date.now() + 10000));
    assert.match(manual(file), /LEGACY_HANDOFF/);
    assert.doesNotMatch(manual(writer), /LEGACY_HANDOFF/);
    assert.match(automatic(), /LEGACY_HANDOFF/);
  });

  test(host + " identity beats recency and no identity never guesses", t => {
    const f = fixture(t, host);
    f.create(sid, 20, 232000);
    const other = f.create(next, 0, 3000);
    fs.appendFileSync(other, JSON.stringify({ timestamp: new Date().toISOString(), type: host === "codex" ? "response_item" : "user",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "other" }] },
      sessionId: next, message: { content: "other" } }) + "\n");
    assert.equal(f.list().find(x => x.isCurrent)?.id, sid);
    delete f.env[host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"];
    assert.ok(!f.list().some(x => x.isCurrent));
  });
}

for (const host of ["claude", "codex"]) {
  const codex = host === "codex";
  const message = (role, value) => {
    const content = Array.isArray(value) ? value : [{ type: codex ? role === "user" ? "input_text" : "output_text" : "text", text: value }];
    return codex ? { type: "response_item", payload: { type: "message", role, content } } :
      { type: role, sessionId: sid, message: { role, content } };
  };
  const user = value => message("user", value);
  const reply = value => {
    const row = message("assistant", value);
    if (!codex && ["FIRST","DROP_A"].includes(value)) row.message.id = "shared";
    return row;
  };
  const boundary = text => codex ? [{ type: "compacted", payload: { message: text } }] :
    [{ type: "system", subtype: "compact_boundary" }, { ...user(text), isCompactSummary: true }];
  const picture = text => [{ type: codex ? "input_text" : "text", text },
    codex ? { type: "input_image", image_url: "data:image/png;base64,DO_NOT_COPY" } :
      { type: "image", source: { data: "DO_NOT_COPY" } }];
  const long = "START" + "q".repeat(19992) + "END";
  const note = "<task-notification>IGNORE_NOTE</task-notification>";
  const queued = picture("QUEUE_ONCE");
  const tool = text => codex ? { type: "response_item", payload: { type: "function_call_output", output: text, call_id: text } } :
    { type: "user", message: { content: [{ type: "tool_result", content: text, tool_use_id: text }] } };
  const body = [user(long), reply("ONLY"), user("two"), reply("TWO_A"), reply("TWO_B"),
    user(picture("three")), reply("FIRST"), reply("DROP_A"), user(note),
    reply("DROP_B\n  \nsecond"), tool("HIDDEN_TOOL"), reply("KEEP_3\n\nsecond\nthird"), reply("LAST"),
    ...(codex ? [user(queued)] : ["enqueue","remove"].map(operation => ({type:"queue-operation", operation, content:queued})).concat(
      {type:"attachment", attachment:{type:"queued_command", commandMode:"prompt", prompt:queued}})),
    reply("QUEUED_ANSWER"), user("fifth"), reply("FIFTH")];
  const write = (file, rows) => fs.writeFileSync(file, (codex ? [{type:"session_meta",payload:{id:sid,cwd:"/fixture",source:"cli"}}, ...rows] : rows)
    .map((r,i) => JSON.stringify({...r, timestamp:new Date(1800000000000+i*1000).toISOString()})).join("\n")+"\n");
  const expectExtract = text => {
    for (const word of [long,"ONLY","TWO_A","TWO_B","FIRST","KEEP_3","LAST","QUEUE_ONCE","QUEUED_ANSWER","FIFTH"])
      assert.equal(text.split(word).length,2,word.slice(0,15));
    assert.doesNotMatch(text,/HIDDEN_TOOL|DROP_A|DROP_B|IGNORE_NOTE|DO_NOT_COPY/);
    assert.match(text,/2 short replies omitted.*L\d+–L\d+/);
    assert.equal((text.match(/\[image L\d+\]/g)||[]).length,2);
  };
  for (const automatic of [false,true]) test(host+" whole dialogue "+(automatic?"automatic":"explicit"), t => {
    const f=fixture(t,host), file=f.create(sid,0,0);
    const rows=[user("EXCLUDED"), ...boundary("SEGMENT_RESULT"), ...body];
    if (!automatic) {
      write(file,[...rows,...boundary("NEW_SWITCH"),user("STILL_LIVE")]);
      const text=f.render(file,"--before-boundary");
      assert.doesNotMatch(text,/EXCLUDED|STILL_LIVE/);
      assert.match(text,/SEGMENT_RESULT/);
      assert.ok(text.indexOf("FIRST") < text.indexOf("KEEP_3"));
      console.log(host, "manual chars", text.length, "tokens", require("./lib/compact-rules").estimateTokens(text));
      expectExtract(text);
      return;
    }
    write(file,[...rows, user("VERBATIM"),tool("REST_TOOL"), ...(codex ? boundary("native") : [])]);
    const prepared={summary:"PREPARED",coveredLine:rows.length+Number(codex)};
    let text;
    if (codex) text=require("./lib/codex-conversation").restoreText({rollout:file,prepared,threshold:400000}).text;
    else {
      const pointer=require("./transcript-lines").readFast(file,sid);
      const all=fs.readFileSync(file,"utf8").trim().split("\n").map(JSON.parse);
      pointer.lines=pointer.rows.map(r=>r.line);
      const msgs=pointer.rows.map(r=>{
        const content=all[r.line-1].message.content;
        const toolResults=content.filter(b=>b.type==="tool_result").map(b=>({text:b.content,tool_use_id:b.tool_use_id}));
        return {role:r.role,text:content.map(b=>b.text||"").join(""),toolUses:[],toolResults};
      });
      const rules=require("./lib/compact-rules");
      const result=rules.assemble(msgs,{...prepared,text:prepared.summary,source:"prepared",anchor:msgs.length-2},
        {host,trigger:"auto",threshold:400000},pointer);
      text=result.map(rules.renderMessage).join("\n");
    }
    console.log(host, "auto chars", text.length, "tokens", require("./lib/compact-rules").estimateTokens(text));
    assert.ok(text.indexOf("FIRST") < text.indexOf("KEEP_3") && text.indexOf("KEEP_3") < text.indexOf("LAST"));
    assert.match(text,/PREPARED[\s\S]+VERBATIM[\s\S]+REST_TOOL/);
    expectExtract(text);
  });

  test(host+" host notices and literal owner line markers", t => {
    const f=fixture(t,host), file=f.create(sid,0,0);
    write(file,[user("real"),reply("OPEN"),reply("PROGRESS"),
      user("<turn_aborted>NOTICE</turn_aborted>"),user("<codex_internal_context>NOTICE</codex_internal_context>"),
      reply("CLOSE"),user("[L1] literal")]);
    const text=f.render(file);
    assert.doesNotMatch(text,/PROGRESS|NOTICE/);
    assert.match(text,/\[L1\] literal/);
  });

  test(host+" handoff belongs to the selected interval", t => {
    const f=fixture(t,host), file=f.create(sid,0,0);
    const dir=path.join(f.home,".claude","super-token-saver-data","-fixture");
    fs.mkdirSync(dir,{recursive:true});
    const stamp = i => fs.writeFileSync(path.join(dir,"handoff.md"),
      "<!-- s-compact "+sid+" "+new Date(1800000000000+i*1000).toISOString()+" -->\nHANDOFF_IN_SPAN");
    write(file,[user("OLD"),...boundary("RESULT"),...body,...boundary("NEXT"),user("ACTIVE")]);
    stamp(6);
    assert.match(f.render(file,"--before-boundary"),/HANDOFF_IN_SPAN/);
    assert.doesNotMatch(f.render(file,"--running-id",next),/HANDOFF_IN_SPAN/);
    stamp(30);
    assert.match(f.render(file,"--running-id",next),/HANDOFF_IN_SPAN/);
    assert.doesNotMatch(f.render(file,"--before-boundary"),/HANDOFF_IN_SPAN/);
  });

  test(host+" saved results respect the selected boundary",t=>{
    const f=fixture(t,host), file=f.create(sid,0,0);
    write(file,[...body,...boundary("FIRST_SWITCH"),user("NEW"),...boundary("LAST_SWITCH"),user("NOW")]);
    const dir=path.join(f.home,".claude","super-token-saver-data",codex?"codex":"","-fixture",sid,"super-compact");
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"1.md"),"STALE_SUMMARY\n\nAn earlier switch through L1.");
    assert.doesNotMatch(f.render(file,"--before-boundary"),/STALE_SUMMARY/);
    write(file,[...body,...boundary("FIRST_SWITCH"),user("NEW")]);
    assert.match(f.render(file,"--before-boundary"),/FIRST_SWITCH/);
  });

  test(host+" three sessions carry the preceding handoff and dialogue into both writers",t=>{
    const f=fixture(t,host);
    const dir=path.join(f.home,".claude","super-token-saver-data","-fixture");
    fs.mkdirSync(dir,{recursive:true});
    const handoff=path.join(dir,"handoff.md"), draft=path.join(f.home,"draft");
    const ids=[sid,next,"33333333-0000-4000-8000-000000000003"];
    for (let i=0;i<3;i++) {
      const file=f.create(ids[i],0,3000);
      fs.utimesSync(file,new Date(),new Date(Date.now()+10000*i));
      f.env[codex?"CODEX_THREAD_ID":"CLAUDE_CODE_SESSION_ID"]=ids[i];
      const prompt=f.script("lib/writer-input.js",host,"/fixture");
      if(i) {
        assert.match(prompt,/FIRST_FACT/);
        assert.ok(prompt.includes("Latest typed "+ids[i-1]));
        assert.ok(prompt.endsWith(fs.readFileSync(path.join(__dirname,"super-compact-prompt.txt"),"utf8").trim()));
      }
      fs.writeFileSync(draft,i ? prompt.match(/FIRST_FACT/)[0]+" SECOND_FACT" : "FIRST_FACT");
      f.script("lib/handoff.js",host,draft,handoff);
      if(i===2) assert.match(prompt,/SECOND_FACT/);
    }
  });
}

for (const host of ["claude","codex"]) {
  test(host+" host occupancy and live tools count against the session trigger", t => {
    const f=fixture(t,host);
    const file=f.create(sid,0,130000);
    const codex=host==="codex";
    const rules=require("./lib/compact-rules");
    const pointer=codex ? require("./lib/codex-conversation").readRollout(file)
      : require("./transcript-lines").readFast(file,sid);
    const msg=(role,text)=>({role,text,toolUses:[]});
    for (const length of [8000,31000,45000]) {
      const msgs=Array.from({length:10},(_,i)=>[msg("user","REQUEST_"+i),msg("assistant","REPLY_"+i+"x".repeat(length))]).flat();
      msgs.push({...msg("user",""),toolResults:[{text:"LIVE"+"z".repeat(84000),tool_use_id:"t"}]});
      const lines=msgs.map((_,i)=>i+1);
      const transcript={...pointer,lines,typed:msgs.map(m=>m.role==="user"&&!!m.text),
        exchanges:rules.exchangesOf(msgs,{lines,typed:msgs.map(m=>m.role==="user"&&!!m.text)}),queued:[]};
      const report={host,threshold:367000,trigger:"auto"};
      const rebuilt=rules.assemble(msgs,{source:"prepared",text:"s".repeat(10500),anchor:20,coveredLine:20},report,transcript);
      const total=130000+rules.sumTokens(rebuilt);
      console.log(host,"reply chars",length,"plugin tokens",total-130000,"total",total,"remaining",367000-total);
      assert.ok(total<367000-13000);
      assert.equal(rebuilt.at(-1),msgs.at(-1));
      assert.equal((rebuilt[0].text.match(/REQUEST_/g)||[]).length,10);
      if(length===45000) assert.match(rebuilt[0].text,/Messages omitted, read L\d+–L\d+/);
      else assert.equal((rebuilt[0].text.match(/REPLY_/g)||[]).length,10);
    }
    assert.equal(pointer.prefixTokens,130000);
  });
}

for(const host of ["claude","codex"]) test(host+" an oversized live result leaves a reference and preserves the owner's words",()=>{
  const rules=require("./lib/compact-rules");
  const asked="WHOLE"+"a".repeat(19995);
  const msgs=[{role:"user",text:asked,toolUses:[]},
    {role:"assistant",text:"",toolUses:[{tool_use_id:"id",tool:"read",input:{}}]},
    {role:"user",text:"",toolUses:[],toolResults:[{tool_use_id:"id",text:""}]}];
  const pointer={lines:[1,2,3],queued:[],exchanges:[{person:[{line:1,text:asked}]}],prefixTokens:130000};
  for (const size of [114000,125000]) {
    msgs[2].toolResults[0].text="huge".repeat(size);
    const result=rules.assemble(msgs,{text:"READY",coveredLine:1,anchor:1,source:"prepared"},
      {host,trigger:"auto",threshold:367000},pointer);
    assert.ok(rules.sumTokens(result)+130000 < rules.safeLimit(367000));
    assert.ok(result[0].text.includes(asked));
    assert.match(result.at(-1).toolResults[0].text,/read L3/);
  }
});

for (const host of ["claude", "codex"]) {
  test(host + " finds project history across account roots even with only memory at the default", t => {
    const f = fixture(t, host);
    const codex = host === "codex";
    const active = path.join(f.home, "custom home");
    const launcher = name => path.join(f.home, "Library", "Application Support", name, "accounts");
    const other = path.join(launcher("vmux"), "second account");
    const legacy = path.join(launcher("ai.ww-w.vmux"), "older account");
    const project = path.join(f.home, ".claude", "projects", "-fixture");
    fs.mkdirSync(path.join(project, "memory"), { recursive: true });
    function move(id, root, archive = false) {
      const original = f.create(id, 0, 120);
      const dest = path.join(root, codex ? (archive ? "archived_sessions" : "sessions") : "projects/-fixture");
      fs.mkdirSync(dest, { recursive: true });
      const file = path.join(dest, path.basename(original));
      fs.renameSync(original, file);
      return file;
    }
    const current = move(sid, active);
    const older = move("33333333-0000-4000-8000-000000000003", legacy);
    fs.utimesSync(older, 1, 1);
    const previous = move(next, other, true);
    fs.symlinkSync(active, path.join(launcher("vmux"), "alias"));
    f.env[codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] = active;
    const args = ["--source", "all", "--current-source", host, "--cwd", "/fixture"];
    for (const positional of [[project], []]) {
      const list = JSON.parse(f.script("list-sessions.js", ...positional, ...args));
      assert.deepEqual(list.map(s => s.originalPath || s.path), [current, previous, older]);
      assert.ok(list[0].isCurrent);
    }
    const handoff = path.join(f.home, ".claude", "super-token-saver-data", "-fixture", "handoff.md");
    fs.mkdirSync(path.dirname(handoff), { recursive: true });
    fs.writeFileSync(handoff, "<!-- s-compact " + next + " 2027-01-15T08:00:00Z -->\nPREVIOUS_HANDOFF");
    for (const text of [f.render(previous, "--running-id", sid), f.script("lib/writer-input.js", host, "/fixture")]) {
      assert.match(text, /PREVIOUS_HANDOFF/);
      assert.ok(text.includes("Latest typed " + next));
    }
    if (codex) {
      const fallback = f.create("44444444-0000-4000-8000-000000000004", 0, 120);
      assert.ok(JSON.parse(f.script("list-sessions.js", ...args)).some(s => s.originalPath === fallback));
    }
  });
}

test("handoff scope excludes the writing procedure in both writer instructions", () => {
  for (const relative of ["super-compact-prompt.txt", "../skills/s-compact/SKILL.md"]) {
    const prompt = fs.readFileSync(path.join(__dirname, relative), "utf8");
    assert.match(prompt, /exclude .*handoff.*(?:sav|cop|print)/i);
  }
});

for (const host of ["claude", "codex"]) {
  test(host + " lists a headless handoff writer but skips unrelated jobs", t => {
    const f = fixture(t, host);
    const job = "33333333-0000-4000-8000-000000000003";
    for (const id of [next, job]) {
      const file = f.create(id, 0, 120);
      const data = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, host === "codex" ? data.replace('"source":"cli"', '"source":"exec"')
        : JSON.stringify({ type: "attachment", entrypoint: "sdk-cli" }) + "\n" + data);
    }
    assert.deepEqual(f.list(), []);
    const handoff = path.join(f.home, ".claude", "super-token-saver-data", "-fixture", "handoff.md");
    fs.mkdirSync(path.dirname(handoff), { recursive: true });
    fs.writeFileSync(handoff, "<!-- s-compact " + next + " 2027-01-15T08:00:00Z -->\nSAVED_WORK");
    assert.deepEqual(f.list().map(s => s.id), [next]);
    assert.match(f.script("lib/writer-input.js", host, "/fixture"), /SAVED_WORK/);
    const all = JSON.parse(f.script("list-sessions.js", "--source", host, "--cwd", "/fixture", "--all"));
    assert.equal(all.length, 2);
  });
}
