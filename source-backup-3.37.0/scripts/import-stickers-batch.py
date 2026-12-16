#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
批量导入表情包 —— 给 whale-girl 的素材库按规格命名并登记标签。

命名规格（与 src/stickers.js 的 META_RE 完全一致）：
    信任X_好感Y_对象…_状态…_原名
例：  信任60_好感45_对象朋友,同事_状态闲聊_ds_开心_01.gif

  · 信任X   = 发这张图需要的最低信任度（-100~100）
  · 好感Y   = 这张图传递的好感，负值=不满/敌意（-100~100）
  · 对象…   = 适合发给谁，多个用逗号分隔（朋友,同事…）
  · 状态…   = 适合什么情境，多个用逗号分隔（闲聊,打招呼时…）
  · 原名    = 原文件名/自定义前缀 + 两位序号 + 扩展名

标签写进 data/stickers/tags.json（"新文件名": "标签1,标签2"），
模型写 [[表情:标签]] 就能点名；同名多张由系统随机挑、连着发不重样。

用法（--cli 命令行，适合脚本/自动化；本机 Python 没装 tkinter，图形界面请用网页版）：
        python scripts/import-stickers-batch.py --cli \
            --images a.jpg b.gif --trust 60 --affinity 45 \
            --objects 朋友,同事 --states 闲聊,打招呼时 \
            --prefix ds_开心 --tags 开心,卖萌
    只看会生成什么名字，不动文件：
        python scripts/import-stickers-batch.py --cli --dry-run --images ...
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path

# ---------------------------------------------------------------- 路径 / 常量
ROOT = Path(__file__).resolve().parent.parent
STICKER_DIR = ROOT / "data" / "stickers"
MANIFEST = STICKER_DIR / "tags.json"

IMAGE_EXT = {".png", ".gif", ".jpg", ".jpeg", ".webp", ".apng"}
META_RE = re.compile(r"^信任(-?\d+)_好感(-?\d+)_对象([^_]+)_状态([^_]+)_(.+)$")
INVALID = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
MAX_OBJECTS = 12   # 跟 stickers.js 的 slice(0,12) 对齐
MAX_STATES = 16    # 跟 stickers.js 的 slice(0,16) 对齐
MAX_TAGS = 8       # 跟 stickerStore.js 的 MAX_TAGS 对齐

DEFAULT_OBJECTS = ["朋友", "好朋友", "恋人", "家人", "同事", "同学", "闺蜜", "群友",
                   "网友", "死党", "知心朋友", "暧昧对象", "喜欢的人", "伴侣",
                   "对头", "讨厌的人", "敌人", "上司", "队友"]
DEFAULT_STATES = ["闲聊", "打招呼时", "刚上线时", "群里冒泡", "开心时", "被逗笑",
                  "聊到高兴事", "分享好消息", "开玩笑", "朋友斗嘴", "互相吐槽",
                  "心情不好", "半夜emo", "压力大", "加班累了", "受委屈", "被气到了",
                  "睡前私聊", "深夜私聊", "想对方了", "独处时刻", "约会愉快",
                  "到饭点了", "求安慰", "求解释", "晒图", "展示成果", "装酷耍帅"]

# ---------------------------------------------------------------- 小工具
def clean_tag(raw) -> str:
    """跟 stickers.js 的 cleanTag 对齐：去空白/引号，去尾部标点，截 20 字。"""
    s = str(raw if raw is not None else "").strip()
    s = re.sub(r'[\s"\'“”`]+', "", s)
    s = re.sub(r'[，。！？!?,.;:~～…]+$', "", s)
    return s[:20]


def split_list(raw) -> list[str]:
    out, seen = [], set()
    for part in re.split(r"[,，、;；\s]+", str(raw or "")):
        t = clean_tag(part)
        if t and t not in seen:
            seen.add(t)
            out.append(t)
    return out


def clamp_int(value, fallback=0) -> int:
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        n = fallback
    return max(-100, min(100, n))


def sanitize_prefix(raw) -> str:
    s = INVALID.sub("_", str(raw or "").strip()).strip("_. ")
    s = re.sub(r"[_\-\s]+\d+$", "", s)   # 去掉已有序号，避免 ds_开心_01_01
    return s or "表情"


def load_manifest() -> dict:
    try:
        data = json.loads(MANIFEST.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_manifest(data: dict) -> None:
    """原子写，避免中途断电把 tags.json 写坏。"""
    STICKER_DIR.mkdir(parents=True, exist_ok=True)
    tmp = MANIFEST.with_name(MANIFEST.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, MANIFEST)


def vocabulary() -> tuple[list[str], list[str], list[str]]:
    """从现有 tags.json + 素材目录提取对象/状态/标签词表，供界面勾选。"""
    objs: set[str] = set()
    states: set[str] = set()
    tags: set[str] = set()
    manifest = load_manifest()
    for name, value in manifest.items():
        if str(name).startswith("_"):
            continue
        m = META_RE.match(str(name))
        if m:
            objs.update(split_list(m.group(3)))
            states.update(split_list(m.group(4)))
        vals = value if isinstance(value, list) else str(value or "")
        tags.update(split_list(vals))
    try:
        for p in STICKER_DIR.iterdir():
            m = META_RE.match(p.name)
            if m:
                objs.update(split_list(m.group(3)))
                states.update(split_list(m.group(4)))
    except Exception:
        pass
    objs.update(DEFAULT_OBJECTS)
    states.update(DEFAULT_STATES)
    return sorted(objs), sorted(states), sorted(tags)


def unique_dest(desired: str, reserved: set[str]) -> Path:
    """目标目录下同名则递增末尾序号；同批次内也不撞名。"""
    candidate = STICKER_DIR / desired
    if not candidate.exists() and desired not in reserved:
        return candidate
    stem, ext = candidate.stem, candidate.suffix
    m = re.match(r"^(.*?)_(\d+)$", stem)
    root = m.group(1) if m else stem
    n = int(m.group(2)) if m else 0
    while True:
        n += 1
        name = f"{root}_{n:02d}{ext}"
        path = STICKER_DIR / name
        if not path.exists() and name not in reserved:
            return path


def build_plan(sources: list[str], *, trust, affinity, objects, states, prefix, tags,
               reserved: set[str] | None = None) -> tuple[list[dict], list[str]]:
    """生成 (源文件, 目标文件, 标签) 计划；不写任何文件。"""
    objs = split_list(objects)[:MAX_OBJECTS] or ["朋友"]
    sts = split_list(states)[:MAX_STATES] or ["闲聊"]
    tgs = split_list(tags)[:MAX_TAGS] or ["开心"]
    pre = sanitize_prefix(prefix)
    head = (f"信任{clamp_int(trust)}_好感{clamp_int(affinity)}_对象{','.join(objs)}"
            f"_状态{','.join(sts)}_{pre}")
    reserved = set(reserved or ())
    plan: list[dict] = []
    errors: list[str] = []
    for raw in sources:
        src = Path(str(raw).strip().strip('"'))
        ext = src.suffix.lower()
        if ext not in IMAGE_EXT:
            errors.append(f"{src.name}: 不支持的格式 {ext or '(无)'}（支持 png/gif/jpg/jpeg/webp/apng）")
            continue
        if not src.is_file():
            errors.append(f"{src}: 文件不存在")
            continue
        dest = unique_dest(f"{head}_01{ext}", reserved)
        reserved.add(dest.name)
        plan.append({"src": src, "dest": dest, "tags": tgs})
    return plan, errors


def apply_plan(plan: list[dict], *, move: bool = False) -> dict:
    """真正导入：复制/移动图片 + 更新 tags.json。逐张报错，一张失败不影响其它。"""
    STICKER_DIR.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest()
    done, failed = [], []
    for item in plan:
        src, dest, tags = item["src"], item["dest"], item["tags"]
        try:
            if move:
                shutil.move(str(src), str(dest))
            else:
                shutil.copy2(str(src), str(dest))
            manifest[dest.name] = ",".join(tags)
            done.append({"name": dest.name, "tags": tags, "from": str(src)})
        except Exception as exc:  # noqa: BLE001
            failed.append({"name": src.name, "error": str(exc)})
    if done:
        save_manifest(manifest)
    return {"ok": not failed, "done": done, "failed": failed, "dir": str(STICKER_DIR)}


# ---------------------------------------------------------------- 命令行
def run_cli(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="批量导入表情包（按 信任X_好感Y_对象…_状态…_原名 命名）")
    ap.add_argument("--cli", action="store_true", help="走命令行模式（不传则打开图形界面）")
    ap.add_argument("--images", nargs="+", default=[], help="要导入的图片路径，可多个")
    ap.add_argument("--trust", default="0", help="信任度 -100~100，默认 0")
    ap.add_argument("--affinity", default="0", help="好感度 -100~100，默认 0")
    ap.add_argument("--objects", default="朋友", help="对象，逗号分隔，如 朋友,同事")
    ap.add_argument("--states", default="闲聊", help="状态，逗号分隔，如 闲聊,打招呼时")
    ap.add_argument("--prefix", default="表情", help="原名前缀，如 ds_开心（自动补 _01）")
    ap.add_argument("--tags", default="开心", help="[[表情:标签]] 用的标签，逗号分隔")
    ap.add_argument("--move", action="store_true", help="移动而不是复制（默认复制，保留原图）")
    ap.add_argument("--dry-run", action="store_true", help="只预览新文件名，不写文件")
    args = ap.parse_args(argv)

    if not args.images:
        ap.error("命令行模式需要 --images，至少给一张图片")
    plan, errors = build_plan(args.images, trust=args.trust, affinity=args.affinity,
                              objects=args.objects, states=args.states,
                              prefix=args.prefix, tags=args.tags)
    for err in errors:
        print("[跳过] " + err)
    if not plan:
        print("没有可导入的图片。")
        return 1
    print(f"共 {len(plan)} 张，目标目录：{STICKER_DIR}")
    for item in plan:
        print(f"  {item['src'].name}  ->  {item['dest'].name}  [{','.join(item['tags'])}]")
    if args.dry_run:
        print("（--dry-run：未写入任何文件）")
        return 0
    result = apply_plan(plan, move=args.move)
    print(f"导入完成：成功 {len(result['done'])} 张，失败 {len(result['failed'])} 张。")
    for f in result["failed"]:
        print(f"  [失败] {f['name']}: {f['error']}")
    print("重启鲸鲸后，模型写 [[表情:标签]] 就能点到新图。")
    return 0 if result["ok"] else 1


# ---------------------------------------------------------------- 图形界面
def run_gui() -> int:
    try:
        import tkinter as tk
        from tkinter import ttk, filedialog, messagebox
    except ImportError:
        print("没有 tkinter，请用 --cli 命令行模式。")
        return 2

    objs, states, tag_words = vocabulary()

    root = tk.Tk()
    root.title("批量导入表情包 · 信任/好感/对象/状态 命名")
    root.geometry("1120x780")
    root.minsize(980, 700)

    v_trust = tk.StringVar(value="0")
    v_aff = tk.StringVar(value="0")
    v_objs = tk.StringVar(value="朋友")
    v_states = tk.StringVar(value="闲聊")
    v_prefix = tk.StringVar(value="表情")
    v_tags = tk.StringVar(value="开心")
    v_move = tk.BooleanVar(value=False)
    v_status = tk.StringVar(value="就绪：选择图片 → 设置参数 → 生成预览 → 导入")

    files: list[str] = []
    plan_box: list[dict] = []

    # ---- ① 选择图片
    f1 = ttk.LabelFrame(root, text="① 选择图片（可一次多选，支持 png/gif/jpg/jpeg/webp/apng）", padding=8)
    f1.pack(fill="x", padx=10, pady=(10, 4))
    bar = ttk.Frame(f1)
    bar.pack(fill="x")
    ttk.Button(bar, text="选择图片…", command=lambda: pick_files()).pack(side="left")
    ttk.Button(bar, text="移除选中", command=lambda: remove_selected()).pack(side="left", padx=6)
    ttk.Button(bar, text="清空", command=lambda: clear_files()).pack(side="left")
    ttk.Label(bar, text="微信里存下来的图先导出成普通图片文件，再在这里多选。").pack(side="left", padx=12)

    list_frame = ttk.Frame(f1)
    list_frame.pack(fill="x", pady=(6, 0))
    file_list = tk.Listbox(list_frame, height=5, selectmode="extended", activestyle="none")
    sb1 = ttk.Scrollbar(list_frame, orient="vertical", command=file_list.yview)
    file_list.configure(yscrollcommand=sb1.set)
    file_list.pack(side="left", fill="x", expand=True)
    sb1.pack(side="right", fill="y")

    def refresh_files():
        file_list.delete(0, "end")
        for f in files:
            file_list.insert("end", f)

    def pick_files():
        picked = filedialog.askopenfilenames(
            title="批量选择图片",
            filetypes=[("图片", "*.png *.gif *.jpg *.jpeg *.webp *.apng"), ("所有文件", "*.*")],
        )
        if picked:
            for p in picked:
                if p not in files:
                    files.append(p)
            refresh_files()
            if len(files) == 1:
                stem = Path(files[0]).stem
                stem = re.sub(r"[_\-\s]+\d+$", "", stem)
                v_prefix.set(stem[:60] or "表情")
            v_status.set(f"已选 {len(files)} 张图片")

    def remove_selected():
        for i in reversed(file_list.curselection()):
            files.pop(i)
        refresh_files()
        v_status.set(f"已选 {len(files)} 张图片")

    def clear_files():
        files.clear()
        refresh_files()
        v_status.set("已清空")

    # ---- ② 命名规格 + ③ 标签
    mid = ttk.Frame(root)
    mid.pack(fill="both", expand=False, padx=10, pady=4)

    f2 = ttk.LabelFrame(mid, text="② 命名规格（这一批统一用，自动生成 信任X_好感Y_对象…_状态…_原名）", padding=8)
    f2.pack(side="left", fill="both", expand=True, padx=(0, 5))

    row0 = ttk.Frame(f2)
    row0.pack(fill="x", pady=2)
    ttk.Label(row0, text="信任 X：").pack(side="left")
    ttk.Spinbox(row0, from_=-100, to=100, textvariable=v_trust, width=8).pack(side="left")
    ttk.Label(row0, text="（最低信任门槛）", foreground="#888").pack(side="left", padx=(4, 14))
    ttk.Label(row0, text="好感 Y：").pack(side="left")
    ttk.Spinbox(row0, from_=-100, to=100, textvariable=v_aff, width=8).pack(side="left")
    ttk.Label(row0, text="（负值=不满/敌意）", foreground="#888").pack(side="left", padx=4)

    def picker(parent, label, values, var, height, limit):
        box = ttk.LabelFrame(parent, text=label, padding=5)
        box.pack(fill="x", pady=4)
        entry = ttk.Entry(box, textvariable=var)
        entry.pack(fill="x")
        hint = ttk.Label(box, text=f"点下面的词可加入（最多 {limit} 个）", foreground="#888")
        hint.pack(anchor="w")
        inner = ttk.Frame(box)
        inner.pack(fill="x")
        lb = tk.Listbox(inner, height=height, selectmode="extended", activestyle="none", exportselection=False)
        sb = ttk.Scrollbar(inner, orient="vertical", command=lb.yview)
        lb.configure(yscrollcommand=sb.set)
        for word in values:
            lb.insert("end", word)
        lb.pack(side="left", fill="x", expand=True)
        sb.pack(side="right", fill="y")

        def on_pick(_event=None):
            picked = [lb.get(i) for i in lb.curselection()]
            merged = split_list(var.get())
            for w in picked:
                if w not in merged:
                    merged.append(w)
            var.set(",".join(merged[:limit]))

        lb.bind("<<ListboxSelect>>", on_pick)
        return entry

    picker(f2, "对象（适合发给谁，逗号分隔）", objs, v_objs, 4, MAX_OBJECTS)
    picker(f2, "状态（适合什么情境，逗号分隔）", states, v_states, 4, MAX_STATES)

    row1 = ttk.Frame(f2)
    row1.pack(fill="x", pady=4)
    ttk.Label(row1, text="原名前缀：").pack(side="left")
    ttk.Entry(row1, textvariable=v_prefix, width=28).pack(side="left")
    ttk.Label(row1, text="→ 自动补 _01.gif / _02.gif …，重名自动往后排", foreground="#888").pack(side="left", padx=8)

    f3 = ttk.LabelFrame(mid, text="③ [[表情:标签]] 点名用的标签（写进 tags.json）", padding=8)
    f3.pack(side="right", fill="both", expand=True, padx=(5, 0))
    ttk.Entry(f3, textvariable=v_tags).pack(fill="x")
    ttk.Label(f3, text=f"已有 {len(tag_words)} 个标签可勾选；模型写 [[表情:标签]] 就会来这里找图。",
              foreground="#888").pack(anchor="w", pady=2)
    search = tk.StringVar()
    ttk.Label(f3, text="过滤标签：", foreground="#888").pack(anchor="w")
    ttk.Entry(f3, textvariable=search).pack(fill="x")

    tag_inner = ttk.Frame(f3)
    tag_inner.pack(fill="both", expand=True, pady=4)
    tag_lb = tk.Listbox(tag_inner, height=12, selectmode="extended", activestyle="none", exportselection=False)
    tag_sb = ttk.Scrollbar(tag_inner, orient="vertical", command=tag_lb.yview)
    tag_lb.configure(yscrollcommand=tag_sb.set)
    for word in tag_words:
        tag_lb.insert("end", word)
    tag_lb.pack(side="left", fill="both", expand=True)
    tag_sb.pack(side="right", fill="y")

    def filter_tags(*_):
        kw = search.get().strip().lower()
        tag_lb.delete(0, "end")
        for word in tag_words:
            if not kw or kw in word.lower():
                tag_lb.insert("end", word)

    search.trace_add("write", filter_tags)

    def on_tag_pick(_event=None):
        picked = [tag_lb.get(i) for i in tag_lb.curselection()]
        merged = split_list(v_tags.get())
        for w in picked:
            if w not in merged:
                merged.append(w)
        v_tags.set(",".join(merged[:MAX_TAGS]))

    tag_lb.bind("<<ListboxSelect>>", on_tag_pick)

    # ---- 操作按钮
    f4 = ttk.Frame(root, padding=(10, 0))
    f4.pack(fill="x", pady=6)
    ttk.Checkbutton(f4, text="移动原图（默认复制，保留原文件）", variable=v_move).pack(side="left")
    ttk.Button(f4, text="① 生成预览", command=preview).pack(side="left", padx=8)
    ttk.Button(f4, text="② 导入素材库", command=do_import).pack(side="left")

    # ---- ④ 预览
    f5 = ttk.LabelFrame(root, text="④ 预览（确认无误再导入）", padding=8)
    f5.pack(fill="both", expand=True, padx=10, pady=(4, 2))
    cols = ("src", "dest", "tags")
    tree = ttk.Treeview(f5, columns=cols, show="headings", height=12)
    tree.heading("src", text="原文件")
    tree.heading("dest", text="新文件名（信任_好感_对象_状态_原名）")
    tree.heading("tags", text="标签")
    tree.column("src", width=300, anchor="w")
    tree.column("dest", width=520, anchor="w")
    tree.column("tags", width=200, anchor="w")
    tsb = ttk.Scrollbar(f5, orient="vertical", command=tree.yview)
    tree.configure(yscrollcommand=tsb.set)
    tree.pack(side="left", fill="both", expand=True)
    tsb.pack(side="right", fill="y")

    ttk.Label(root, textvariable=v_status, anchor="w", padding=(10, 2)).pack(fill="x")

    def preview():
        nonlocal plan_box
        if not files:
            messagebox.showinfo("提示", "先选几张图片。")
            return
        plan_box, errors = build_plan(
            files, trust=v_trust.get(), affinity=v_aff.get(), objects=v_objs.get(),
            states=v_states.get(), prefix=v_prefix.get(), tags=v_tags.get(),
        )
        tree.delete(*tree.get_children())
        for item in plan_box:
            tree.insert("", "end", values=(item["src"].name, item["dest"].name, ",".join(item["tags"])))
        msg = f"预览 {len(plan_box)} 张"
        if errors:
            msg += f"；跳过 {len(errors)} 张：{errors[0]}"
        v_status.set(msg)

    def do_import():
        nonlocal plan_box
        if not plan_box:
            preview()
            if not plan_box:
                return
        if not messagebox.askyesno("确认导入",
                                   f"把 {len(plan_box)} 张图导入\n{STICKER_DIR}\n并写入 tags.json？\n"
                                   + ("（当前是移动，原图会被挪走）" if v_move.get() else "（当前是复制，原图保留）")):
            return
        result = apply_plan(plan_box, move=v_move.get())
        ok_n = len(result["done"])
        fail_n = len(result["failed"])
        v_status.set(f"完成：成功 {ok_n} 张，失败 {fail_n} 张。重启鲸鲸后 [[表情:标签]] 即可点到。")
        if fail_n:
            messagebox.showwarning("部分失败", "\n".join(f"{f['name']}: {f['error']}" for f in result["failed"][:8]))
        else:
            messagebox.showinfo("导入完成", f"成功导入 {ok_n} 张。\n\n重启鲸鲸后生效。")

    root.mainloop()
    return 0


if __name__ == "__main__":
    if "--cli" in sys.argv:
        sys.exit(run_cli(sys.argv[1:]))
    print("本机 Python 没有 tkinter，请改用网页版：双击项目根目录的「批量导入表情（网页版）.bat」")
    print("命令行批量导入请加 --cli 参数，例如：")
    print('  python scripts/import-stickers-batch.py --cli --images a.jpg --trust 60 --tags 开心')
    sys.exit(2)
