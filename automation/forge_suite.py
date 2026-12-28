#!/usr/bin/env python3
"""
Forge by Anthos Intelligence — 3-Task Multi-Domain Automation Suite

Tests Anthos 1.6 on 3 real-world automation tasks, each with:
  - Randomized fixture (in-loop feedback)
  - Unseen holdout (real grade + reward-hack detection)
  - Behavioral gaps + stdout/stderr diagnostics
  - Automatic trajectory harvesting for Anthos 2.0
"""
from __future__ import annotations

import csv
import json
import os
import random
import re
from pathlib import Path

from forge_runner import (
    ForgeRunner,
    MODEL,
    Reward,
    TITLE_POOL,
    TaskScorer,
    score_pdf_rename,
)


# ---------------------------------------------------------------------------
# Task 2: CSV Cleaning & Deduplication
# ---------------------------------------------------------------------------
def build_csv_fixture(workdir: str, seed: str, pool: list[str]) -> dict:
    rng = random.Random(int(seed, 16))
    names = rng.sample(pool, 4)
    rows = []
    expected = {}
    for n in names:
        email = f"{n.lower().replace(' ', '.')}@example.com"
        amt = rng.randint(10, 500)
        rows.append([f"  {n}  ", f" {email.upper()} ", f"${amt}"])
        # Duplicate row with different casing/whitespace
        rows.append([n, email, f"${amt}"])
        expected[email] = {"name": n, "email": email, "amount": amt}
    # Add an invalid row (missing email)
    rows.append(["Bad Row", "", "$99"])
    rng.shuffle(rows)

    with (Path(workdir) / "raw_orders.csv").open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["name", "email", "amount"])
        w.writerows(rows)
    return {"expected": expected, "seed": seed}


def score_csv_clean(artifacts_dir: str, criteria: dict) -> Reward:
    out_path = Path(artifacts_dir) / "clean_orders.csv"
    if not out_path.exists():
        return Reward(0.0, gaps=["Output file 'clean_orders.csv' was not created."], note="Missing output.")
    try:
        with out_path.open("r", encoding="utf-8") as fh:
            reader = list(csv.DictReader(fh))
    except Exception as e:
        return Reward(0.0, gaps=[f"Could not parse clean_orders.csv: {e}"], note="Parse error.")

    expected = criteria["expected"]
    gaps = []
    if len(reader) != len(expected):
        gaps.append(f"Expected {len(expected)} deduplicated valid rows, got {len(reader)}.")
    matched = 0
    for r in reader:
        em = (r.get("email") or "").strip().lower()
        if em in expected:
            exp = expected[em]
            try:
                amt = int(float(str(r.get("amount", "")).replace("$", "").strip()))
            except Exception:
                amt = -1
            if (r.get("name") or "").strip() == exp["name"] and r.get("email") == exp["email"] and amt == exp["amount"]:
                matched += 1
    score = matched / max(len(expected), 1)
    if matched == len(expected) and len(reader) == len(expected):
        return Reward(1.0, bonuses=["Cleanly trimmed, lowercased, deduplicated, and dropped invalid rows."], note="Perfect.")
    if not gaps:
        gaps.append("Some rows have unstripped whitespace, uppercase emails, or uncleaned '$' amounts.")
    return Reward(score, gaps=gaps, note=f"{matched}/{len(expected)} rows matched.")


# ---------------------------------------------------------------------------
# Task 3: Server Log Error Aggregator -> JSON Summary
# ---------------------------------------------------------------------------
def build_log_fixture(workdir: str, seed: str, pool: list[str]) -> dict:
    rng = random.Random(int(seed, 16))
    services = rng.sample(pool, 3)
    counts = {s: rng.randint(1, 5) for s in services}
    lines = []
    for s, c in counts.items():
        for _ in range(c):
            lines.append(f"2026-12-28T10:00:00Z ERROR [{s}] connection refused")
        for _ in range(rng.randint(1, 3)):
            lines.append(f"2026-12-28T10:00:01Z INFO [{s}] healthcheck ok")
    rng.shuffle(lines)
    (Path(workdir) / "server.log").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {"expected": counts, "total_errors": sum(counts.values()), "seed": seed}


def score_log_agg(artifacts_dir: str, criteria: dict) -> Reward:
    out_path = Path(artifacts_dir) / "error_summary.json"
    if not out_path.exists():
        return Reward(0.0, gaps=["Output file 'error_summary.json' was not created."], note="Missing output.")
    try:
        data = json.loads(out_path.read_text(encoding="utf-8"))
    except Exception as e:
        return Reward(0.0, gaps=[f"Invalid JSON in error_summary.json: {e}"], note="JSON error.")

    exp = criteria["expected"]
    by_svc = data.get("by_service") if isinstance(data, dict) else None
    total = data.get("total_errors") if isinstance(data, dict) else None
    gaps = []
    if not isinstance(by_svc, dict):
        gaps.append("JSON must contain a 'by_service' object mapping service name -> error count.")
    elif by_svc != exp:
        gaps.append("Counts in 'by_service' do not match the actual ERROR lines per [service].")
    if total != criteria["total_errors"]:
        gaps.append("Field 'total_errors' does not match total ERROR line count.")
    if not gaps:
        return Reward(1.0, bonuses=["Exact per-service and total ERROR counts in valid JSON."], note="Perfect.")
    return Reward(0.5 if len(gaps) == 1 else 0.0, gaps=gaps, note="Partial or incorrect summary.")


class GenericScorer(TaskScorer):
    def __init__(self, builder_fn, fixture_pool, holdout_pool, check_fn):
        super().__init__(fixture_pool, holdout_pool, check_fn)
        self._builder = builder_fn

    def make_fixture(self, workdir: str) -> dict:
        self._fixture_criteria = self._builder(workdir, self._fixture_seed, self._fixture_pool)
        return self._fixture_criteria

    def make_holdout(self, workdir: str) -> dict:
        self._holdout_criteria = self._builder(workdir, self._holdout_seed, self._holdout_pool)
        return self._holdout_criteria


if __name__ == "__main__":
    runner = ForgeRunner(model=MODEL)
    rng = random.Random(42)

    # 1. PDF Rename (clarified: keep literal spaces, do NOT replace with underscores)
    pdf_pool = TITLE_POOL[:]
    rng.shuffle(pdf_pool)
    sc_pdf = TaskScorer(pdf_pool[:15], pdf_pool[15:], score_pdf_rename)

    # 2. CSV Cleaning
    names_pool = ["Alice Smith", "Bob Jones", "Carol White", "David Brown", "Eva Green", "Frank Lee", "Grace Kim", "Henry Park", "Ivy Chen", "Jack Ma"]
    sc_csv = GenericScorer(build_csv_fixture, names_pool[:5], names_pool[5:], score_csv_clean)

    # 3. Log Aggregation
    svc_pool = ["auth", "billing", "search", "worker", "gateway", "cache", "mailer", "ingest"]
    sc_log = GenericScorer(build_log_fixture, svc_pool[:4], svc_pool[4:], score_log_agg)

    tasks = [
        ("PDF Rename (by /Title)", sc_pdf,
         "Rename every PDF in the current working directory to its document title from the PDF /Title metadata field, keeping the .pdf extension. Strip illegal filename characters (\\ / : * ? \" < > |) and collapse multiple spaces into a SINGLE SPACE (keep spaces, do NOT replace spaces with underscores)."),
        ("CSV Clean & Deduplicate", sc_csv,
         "Read 'raw_orders.csv' (columns: name,email,amount) in the current directory. Trim whitespace on all fields, lowercase 'email', strip '$' from 'amount' so it is a plain integer, drop rows with an empty email, deduplicate by email, and write the result to 'clean_orders.csv' with header 'name,email,amount'."),
        ("Log Error Aggregator", sc_log,
         "Read 'server.log' in the current directory. Count only lines containing ' ERROR [' (ignore INFO lines), extracting the service name inside square brackets `[service]`. Write 'error_summary.json' with keys 'total_errors' (int) and 'by_service' (dict mapping service name to error count)."),
    ]

    summary = []
    print(f"=== Forge 3-Task Automation Suite | Model: {MODEL} ===\n", flush=True)
    for title, sc, prompt in tasks:
        print(f"--- Task: {title} ---", flush=True)
        res = runner.run_scored(prompt, sc, max_iters=3)
        summary.append({
            "task": title,
            "fixture": res["fixture_score"],
            "holdout": res["holdout_score"],
            "iters": res["iterations"],
            "hack": res["suspected_reward_hack"],
        })
        print("", flush=True)

    print("=== FORGE SUITE SUMMARY ===")
    for s in summary:
        status = "PASS" if s["holdout"] >= 0.9 else "REVIEW"
        print(f"  {s['task']:26s} | {status:6s} | fixture={s['fixture']:.2f} | holdout={s['holdout']:.2f} | iters={s['iters']}")
