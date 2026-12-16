# -*- coding: utf-8 -*-
"""一次性修复「人物档案 / 记忆曲线 / 旧笔记」里的人名。

来源优先级（从聊天记录到通讯录，越靠前越可信）：
  1. 聊天记录里自己报的真实姓名（"记住主人的真实姓名叫<已脱敏-姓名>" / "我的名字叫X" / "我叫X"）
  2. 通讯录备注 remark
  3. 通讯录昵称 nick_name
  4. 通讯录微信号 alias
都能对上的情况下，聊天记录里报过的名字优先（比如主人真名「<已脱敏-姓名>」优先于
微信昵称「Deepseek」）。

用法（在项目根目录）：
    runtime\\python\\python.exe scripts\\fix-archive-names.py
"""
import os
import re
import json
import glob
import sqlite3

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GARBAGE = re.compile(r"wechatu|wechatauto|mmui|klicken|den\s*text", re.IGNORECASE)
PLACEHOLDERS = {"微信好友", "群友", "朋友", ""}
# 聊天里报名字的说法
REAL_NAME_PATS = [
    re.compile(r"真实姓名(?:叫|是|为)?\s*([^\s，。！？,，]{2,8})"),
    re.compile(r"(?:我的)?名字(?:叫|是)\s*([^\s，。！？,，]{2,8})"),
    re.compile(r"记住.{0,6}(?:真实姓名|名字)(?:叫|是)\s*([^\s，。！？,，]{2,8})"),
]


def clean(raw, sender=""):
    n = str(raw or "").strip()
    if not n:
        return ""
    if str(sender or "").strip() == n:
        return ""
    if GARBAGE.search(n):
        return ""
    return n


def find_contact_db():
    base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    pat = os.path.join(base, "Temp", "wechatauto_db", "*", "contact__contact.db")
    for p in glob.glob(pat):
        if os.path.exists(p):
            return p
    return None


def build_name_map(contact_db):
    """wxid -> 最好认的名字（备注→昵称→微信号，过滤垃圾）。"""
    m = {}
    if not contact_db or not os.path.exists(contact_db):
        return m
    conn = sqlite3.connect(contact_db)
    try:
        rows = conn.execute("SELECT username, remark, nick_name, alias FROM contact").fetchall()
    finally:
        conn.close()
    for username, remark, nick, alias in rows:
        if not username:
            continue
        for cand in (remark, nick, alias):
            name = clean(cand, username)
            if name:
                m[str(username)] = name
                break
    return m


def extract_chat_real_names(store_path):
    """从聊天记录里挖「自己报的名字」。返回 {名字: 出现次数}。"""
    names = {}
    if not os.path.exists(store_path):
        return names
    d = json.load(open(store_path, encoding="utf-8"))
    for sess in (d.get("sessions") or {}).values():
        for m in (sess.get("messages") or []):
            if not isinstance(m, dict):
                continue
            text = str(m.get("text") or "")
            if m.get("role") != "user":
                continue
            for pat in REAL_NAME_PATS:
                for hit in pat.findall(text):
                    n = clean(hit)
                    if n and len(n) >= 2:
                        names[n] = names.get(n, 0) + 1
    return names


def resolve_master_name(config, chat_names):
    """主人到底叫什么：聊天报过的名字（且在 master.names 里）优先，否则 names[0]。"""
    master = (config.get("persona") or {}).get("master") or {}
    names = [str(x).strip() for x in (master.get("names") or []) if str(x).strip()]
    if not names:
        return ""
    for n in sorted(chat_names, key=lambda x: -chat_names[x]):
        if n in names:
            return n
    return names[0]


def needs_fix(name, uid=""):
    n = str(name or "").strip()
    if not n:
        return True
    if n == str(uid or "").strip():
        return True
    if n in PLACEHOLDERS:
        return True
    return bool(GARBAGE.search(n))


def atomic_write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main():
    cfg = json.load(open(os.path.join(ROOT, "config.json"), encoding="utf-8"))
    master = (cfg.get("persona") or {}).get("master") or {}
    master_wxids = [str(x).strip() for x in (master.get("wxids") or []) if str(x).strip()]

    contact_db = find_contact_db()
    name_map = build_name_map(contact_db)
    chat_names = extract_chat_real_names(os.path.join(ROOT, "data", "store.json"))
    master_name = resolve_master_name(cfg, chat_names)

    print("contact.db:", contact_db or "(没找到)")
    print("聊天里报过的名字:", chat_names or "(无)")
    print("主人显示名:", master_name or "(无)")
    print("通讯录解析到", len(name_map), "个名字")

    total = 0

    def best_name(uid):
        if uid in master_wxids and master_name:
            return master_name
        return name_map.get(uid) or ""

    def should_override(cur, uid):
        # 主人：聊天记录报过的真名优先，哪怕现在写的是干净昵称也改过来
        if uid in master_wxids and master_name and cur != master_name:
            return True
        return needs_fix(cur, uid)

    # 1) profiles.json
    pf = os.path.join(ROOT, "data", "profiles.json")
    if os.path.exists(pf):
        d = json.load(open(pf, encoding="utf-8"))
        for pid, p in (d.get("people") or {}).items():
            uid = p.get("uid", "")
            cur = p.get("name", "")
            if should_override(cur, uid):
                better = best_name(uid)
                if better and better != cur:
                    p["name"] = better
                    total += 1
                    print("profiles.json: %s 「%s」→「%s」" % (uid, cur, better))
        atomic_write(pf, d)

    # 2) memory-curve.json
    mc = os.path.join(ROOT, "data", "memory-curve.json")
    if os.path.exists(mc):
        d = json.load(open(mc, encoding="utf-8"))
        for lst in ("items", "forgotten"):
            for it in d.get(lst) or []:
                uid = it.get("uid", "")
                cur = it.get("name", "")
                if should_override(cur, uid):
                    better = best_name(uid)
                    if better and better != cur:
                        it["name"] = better
                        total += 1
        atomic_write(mc, d)
        print("memory-curve.json 已处理")

    # 3) store.json
    st = os.path.join(ROOT, "data", "store.json")
    if os.path.exists(st):
        d = json.load(open(st, encoding="utf-8"))
        for sess in (d.get("sessions") or {}).values():
            for uid, p in (sess.get("profiles") or {}).items():
                if not isinstance(p, dict):
                    continue
                cur = p.get("name", "")
                if should_override(cur, uid):
                    better = best_name(uid)
                    if better and better != cur:
                        p["name"] = better
                        total += 1
        atomic_write(st, d)
        print("store.json 已处理")

    print("共修正", total, "处名字")


if __name__ == "__main__":
    main()
