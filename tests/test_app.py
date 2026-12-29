import io
import shutil
import tempfile
import unittest
from pathlib import Path

import app as server_module
import database as db


class ScoutingDashboardTestCase(unittest.TestCase):
    def setUp(self):
        self.tmpdir = Path(tempfile.mkdtemp(prefix="scouting_test_"))
        self.db_path = self.tmpdir / "test.db"
        self.cfg_path = self.tmpdir / "game_config.json"
        self.upload_dir = self.tmpdir / "uploads"
        self.upload_dir.mkdir(parents=True, exist_ok=True)

        shutil.copy(db.BASE_DIR / "configs" / "reefscape_2025_demo.json", self.cfg_path)
        for f in (db.BASE_DIR / "uploads").glob("*.txt"):
            shutil.copy(f, self.upload_dir / f.name)

        server_module.app.config["TESTING"] = True
        server_module.app.config["DB_PATH"] = self.db_path
        server_module.app.config["CONFIG_PATH"] = self.cfg_path
        server_module.app.config["UPLOAD_FOLDER"] = self.upload_dir
        server_module.bootstrap_storage()
        self.client = server_module.app.test_client()

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_bootstrap_loads_original_31_uploads(self):
        res = self.client.get("/api/bootstrap")
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertEqual(data["overview"]["kpis"]["recordCount"], 31)
        self.assertEqual(data["overview"]["kpis"]["teamCount"], 25)
        self.assertEqual(len(data["pickLists"]), 2)
        self.assertIn("overview", data["config"]["presets"])
        self.assertIn("all_numbers", data["config"]["presets"])
        self.assertIsNone(data["myTeam"])

    def test_bulk_upload_all_generated_test_data_files(self):
        test_dir = db.BASE_DIR / "test_data"
        txt_files = sorted(test_dir.glob("*.txt"))
        self.assertGreaterEqual(len(txt_files), 40)

        payload = {"files": [(io.BytesIO(p.read_bytes()), p.name) for p in txt_files]}
        res = self.client.post("/api/upload", data=payload, content_type="multipart/form-data")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["inserted"], len(txt_files))
        self.assertEqual(body["errors"], [])

        ov = self.client.get("/api/overview").get_json()["overview"]
        self.assertEqual(ov["kpis"]["recordCount"], 31 + len(txt_files))
        by_team = {t["teamnum"]: t for t in ov["teams"]}

        # Check exact stacked-point tie and colon preservation in notes
        m28_211 = next(m for m in by_team[211]["matchHistory"] if m["matchnum"] == 28)
        m28_212 = next(m for m in by_team[212]["matchHistory"] if m["matchnum"] == 28)
        self.assertEqual(m28_211["computed"]["total_points"], 70.0)
        self.assertEqual(m28_212["computed"]["total_points"], 70.0)
        self.assertIn("Consistent cycles: 10s avg", m28_211["notes"])

        # Check all four endgame enum categories exist
        endgame_totals = {"Deep": 0, "Shallow": 0, "Parked": 0, "None": 0}
        for t in ov["teams"]:
            for k, v in t["enums"]["endgame"]["counts"].items():
                if k in endgame_totals:
                    endgame_totals[k] += v
        for k in ("Deep", "Shallow", "Parked", "None"):
            self.assertGreater(endgame_totals[k], 0, f"Expected >0 {k} climbs")

        # Re-uploading updates existing rows without duplicates
        payload2 = {"files": [(io.BytesIO(p.read_bytes()), p.name) for p in txt_files[:5]]}
        res2 = self.client.post("/upload-scouting", data=payload2, content_type="multipart/form-data")
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(res2.get_json()["inserted"], 0)
        self.assertEqual(res2.get_json()["updated"], 5)

    def test_exact_scoring_math(self):
        sample = "\n".join([
            "YOURNAME: Scout 1",
            "TEAMNUM: 9999",
            "MATCHNUM: 99",
            "COLOR: Red",
            "MOBILITY: true",
            "AUTONCORAL1: 1",
            "AUTONCORAL2: 1",
            "AUTONCORAL3: 1",
            "AUTONCORAL4: 1",
            "AUTONALGAEPRO: 1",
            "AUTONALGAENET: 1",
            "TELECORAL1: 1",
            "TELECORAL2: 1",
            "TELECORAL3: 1",
            "TELECORAL4: 1",
            "TELEALGAEPRO: 1",
            "TELEALGAENET: 1",
            "ENDGAME: Shallow",
            "NOTES: Check: colon & <script>alert(1)</script>",
        ])
        res = self.client.post("/api/upload", json={"rawText": sample})
        self.assertEqual(res.status_code, 200)
        team = self.client.get("/api/teams/9999").get_json()["team"]
        m = team["matchHistory"][0]
        self.assertEqual(m["computed"]["auto_points"], 33.0)
        self.assertEqual(m["computed"]["teleop_points"], 24.0)
        self.assertEqual(m["computed"]["endgame_points"], 6.0)
        self.assertEqual(m["computed"]["total_points"], 63.0)
        self.assertEqual(m["computed"]["coral_l4"], 2.0)
        self.assertEqual(m["notes"], "Check: colon & <script>alert(1)</script>")

    def test_persistence_across_restart(self):
        pl = db.create_pick_list("Alliance Picks", "", db_path=self.db_path)
        db.update_pick_list(pl["id"], items=[{"teamnum": 111, "picked": False, "note": ""}], db_path=self.db_path)
        server_module.bootstrap_storage()
        lists = db.fetch_pick_lists(db_path=self.db_path)
        found = next((l for l in lists if l["id"] == pl["id"]), None)
        self.assertIsNotNone(found)
        self.assertEqual(found["items"][0]["teamnum"], 111)

    def test_pick_list_crud_seed_and_export(self):
        created = self.client.post("/api/pick_lists", json={"name": "Elims"}).get_json()["pickList"]
        seeded = self.client.post(f"/api/pick_lists/{created['id']}/seed", json={"metric": "total_points"}).get_json()["pickList"]
        self.assertEqual(len(seeded["items"]), 25)
        seeded["items"][0]["picked"] = True
        updated = self.client.put(f"/api/pick_lists/{created['id']}", json={"items": seeded["items"]}).get_json()["pickList"]
        self.assertTrue(updated["items"][0]["picked"])

        txt = self.client.get("/api/export/pick_lists.txt")
        self.assertEqual(txt.status_code, 200)
        self.assertIn("[PICKED]", txt.get_data(as_text=True))
        self.assertEqual(self.client.delete(f"/api/pick_lists/{created['id']}").status_code, 200)

    def test_biocore_template_switch_preserves_records(self):
        sw = self.client.post("/api/config/apply_template", json={"templateId": "biocore_2027_template"})
        self.assertEqual(sw.status_code, 200)
        self.assertEqual(sw.get_json()["config"]["seasonId"], "biocore-2027-template")
        self.assertEqual(len(db.fetch_records(season_id=None, db_path=self.db_path)), 31)

        r = self.client.post("/api/upload", json={
            "rawText": "MATCHNUM: 1\nTEAMNUM: 112\nAUTO_LEAVE: true\nAUTO_PRIMARY: 2\nTELE_PRIMARY: 5\nENDGAME: Tier 3\n"
        })
        self.assertEqual(r.status_code, 200)
        t = self.client.get("/api/teams/112").get_json()["team"]
        self.assertEqual(t["primaryMean"], 40.0)

    def test_rebuilt_2026_scoring_and_demo_upload(self):
        sw = self.client.post("/api/config/apply_template", json={"templateId": "rebuilt_2026"})
        self.assertEqual(sw.status_code, 200)
        self.assertEqual(sw.get_json()["config"]["seasonId"], "rebuilt-2026")

        # Verify exact 2026 REBUILT scoring math (Auto Fuel 1, Auto Tower 15, Tele/End Fuel 1, Tower L3 30)
        sample = "\n".join([
            "YOURNAME: Scout 1",
            "TEAMNUM: 111",
            "MATCHNUM: 99",
            "COLOR: Blue",
            "AUTO_FUEL: 20",
            "AUTO_TOWER: true",
            "TELE_FUEL: 110",
            "ENDGAME_FUEL: 40",
            "FUEL_PASSED: 18",
            "ENDGAME: Level 3",
        ])
        self.assertEqual(self.client.post("/api/upload", json={"rawText": sample}).status_code, 200)
        t = self.client.get("/api/teams/111").get_json()["team"]
        m = t["matchHistory"][0]
        self.assertEqual(m["computed"]["auto_points"], 35.0)
        self.assertEqual(m["computed"]["teleop_points"], 150.0)
        self.assertEqual(m["computed"]["endgame_points"], 30.0)
        self.assertEqual(m["computed"]["total_points"], 215.0)
        self.assertEqual(m["computed"]["total_fuel"], 170.0)

        # Upload all generated REBUILT 2026 demo files
        sv_dir = db.BASE_DIR / "test_data_rebuilt_2026"
        txt_files = sorted(sv_dir.glob("*.txt"))
        self.assertGreaterEqual(len(txt_files), 40)
        payload = {"files": [(io.BytesIO(p.read_bytes()), p.name) for p in txt_files]}
        res = self.client.post("/api/upload", data=payload, content_type="multipart/form-data")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["errors"], [])
        self.assertEqual(body["inserted"] + body["updated"], len(txt_files))

    def test_legacy_endpoints_exports_and_security(self):
        self.assertEqual(self.client.get("/").status_code, 200)
        self.assertEqual(self.client.get("/teams").status_code, 200)
        self.assertEqual(len(self.client.get("/api/raw_data").get_json()), 31)
        self.assertEqual(self.client.get("/api/team_performance/8").status_code, 200)
        self.assertEqual(self.client.get("/api/category_performance/8/total_coral").status_code, 200)
        self.assertEqual(self.client.get("/api/category_performance/8/climb").status_code, 200)
        self.assertEqual(self.client.get("/api/category_performance/8/invalid").status_code, 400)
        self.assertEqual(self.client.get("/api/export/teams.csv").status_code, 200)
        self.assertEqual(self.client.get("/api/export/records.csv").status_code, 200)
        self.assertEqual(self.client.get("/api/export/records.txt").status_code, 200)
        self.assertEqual(db.safe_upload_filename("../../etc/passwd"), "passwd")

    def test_raw_record_viewer_and_export_previews(self):
        sample = (
            "YOURNAME: Scout 2\n"
            "TEAMNUM: 112\n"
            "MATCHNUM: 46\n"
            "COLOR: Red\n"
            "MOBILITY: true\n"
            "AUTONCORAL4: 1\n"
            "TELECORAL4: 3\n"
            "ENDGAME: Deep\n"
            "NOTES: Exact raw check: Q46\n"
        )
        self.assertEqual(self.client.post("/api/upload", json={"rawText": sample}).status_code, 200)
        recs = self.client.get("/api/records").get_json()["records"]
        rec46 = next(r for r in recs if r["teamnum"] == 112 and r["matchnum"] == 46)

        raw_res = self.client.get(f"/api/records/{rec46['id']}/raw")
        self.assertEqual(raw_res.status_code, 200)
        raw_body = raw_res.get_json()
        self.assertIn("NOTES: Exact raw check: Q46", raw_body["rawText"])
        self.assertIn("TEAMNUM: 112", raw_body["canonicalText"])

        for kind in ("records_txt", "pick_lists_txt", "teams_csv", "records_csv"):
            pr = self.client.get(f"/api/export/preview/{kind}")
            self.assertEqual(pr.status_code, 200)
            pbody = pr.get_json()
            self.assertGreater(pbody["lineCount"], 0)
            self.assertTrue(pbody["content"].strip())

        self.assertEqual(self.client.get("/api/export/preview/unknown").status_code, 404)

    def test_official_event_day2_predictions_and_match_detail(self):
        import frc_api

        # Verify event key parsing handles raw keys, spaces, and full TBA/Statbotics/FIRST URLs
        self.assertEqual(frc_api.validate_event_key("https://www.thebluealliance.com/event/2026casnv"), "2026casnv")
        self.assertEqual(frc_api.validate_event_key("https://www.statbotics.io/event/2026casnv#matches"), "2026casnv")
        self.assertEqual(frc_api.validate_event_key("https://frc-events.firstinspires.org/2026/CASNV"), "2026casnv")
        self.assertEqual(frc_api.validate_event_key("2026 CASNV"), "2026casnv")

        matches = [
            {
                "match_key": "2026test_qm1", "event_key": "2026test", "comp_level": "qm",
                "set_number": 1, "match_number": 1, "label": "Quals 1", "sort_order": 1001,
                "red_teams": [112, 111, 113], "blue_teams": [114, 115, 116],
                "red_score": 210, "blue_score": 110, "winner": "red", "status": "completed",
                "has_video": True, "video_key": "JwxVX_YtTQw",
                "pred_red_score": 200.0, "pred_blue_score": 120.0, "pred_red_win_prob": 84.0,
                "pred_source": "OPR Model", "breakdown": {"rows": [{"label": "Total Auto", "red": "40", "blue": "20"}]},
            },
            {
                "match_key": "2026test_qm2", "event_key": "2026test", "comp_level": "qm",
                "set_number": 1, "match_number": 2, "label": "Quals 2", "sort_order": 1002,
                "red_teams": [111, 114, 116], "blue_teams": [112, 113, 115],
                "red_score": 180, "blue_score": 140, "winner": "red", "status": "completed",
                "has_video": True, "video_key": "Zlelgh2yWNQ",
                "pred_red_score": 175.0, "pred_blue_score": 145.0, "pred_red_win_prob": 71.0,
                "pred_source": "OPR Model", "breakdown": {"rows": [{"label": "Total Score", "red": "180", "blue": "140"}]},
            },
            {
                "match_key": "2026test_qm3", "event_key": "2026test", "comp_level": "qm",
                "set_number": 1, "match_number": 3, "label": "Quals 3", "sort_order": 1003,
                "red_teams": [112, 111, 115], "blue_teams": [113, 114, 116],
                "red_score": 230, "blue_score": 95, "winner": "red", "status": "completed",
                "has_video": True, "video_key": "7zuIRjTk56A",
                "pred_red_score": 215.0, "pred_blue_score": 115.0, "pred_red_win_prob": 89.0,
                "pred_source": "OPR Model", "breakdown": {},
            },
        ]
        teams = {
            tn: {"teamnum": tn, "nickname": "", "official_rank": idx + 1, "wins": 2, "losses": 1, "ties": 0, "opr": 90.0 - idx * 10}
            for idx, tn in enumerate([111, 112, 113, 114, 115, 116])
        }
        db.save_event_bundle({
            "event": {"event_key": "2026test", "name": "Test Event 2026", "year": 2026},
            "teams": teams,
            "matches": matches,
            "sources": ["Test Fixture"],
        }, db_path=self.db_path)
        db.set_setting("my_team_number", "112", db_path=self.db_path)

        # Out-of-sample OPR sees only qual matches up to cutoff
        d1_oprs = frc_api.compute_oprs_from_matches(matches, max_qual_match=2)
        self.assertEqual(len(d1_oprs), 6)

        res = self.client.get("/api/event/matches?day1_cutoff=2")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["day1Cutoff"], 2)
        self.assertEqual(body["upcomingCount"], 1)
        q3 = next(m for m in body["matches"] if m["matchKey"] == "2026test_qm3")
        self.assertTrue(q3["simulatedUpcoming"])
        self.assertEqual(q3["status"], "upcoming")
        self.assertIsNone(q3["redScore"])
        self.assertEqual(q3["actualRedScore"], 230)
        self.assertIn("Day 1 OPR", q3["predSource"])
        self.assertEqual(body["myTeamSummary"]["remainingCount"], 1)

        det = self.client.get("/api/event/match/2026test_qm2/detail")
        self.assertEqual(det.status_code, 200)
        dbody = det.get_json()
        self.assertEqual(dbody["match"]["videoKey"], "Zlelgh2yWNQ")
        self.assertEqual(dbody["match"]["embedUrl"], "https://www.youtube.com/embed/Zlelgh2yWNQ?rel=0&modestbranding=1")
        self.assertEqual(len(dbody["breakdownRows"]), 1)

        yt_redir = self.client.get("/api/event/match/2026test_qm2/youtube")
        self.assertEqual(yt_redir.status_code, 302)
        self.assertEqual(yt_redir.headers["Location"], "https://www.youtube.com/watch?v=Zlelgh2yWNQ")

        self.assertEqual(self.client.post("/api/event/clear").status_code, 200)
        self.assertIsNone(self.client.get("/api/event/status").get_json()["event"])

    def test_strategy_matchup_synergy_dpr_ccwm_and_outliers(self):
        import frc_api

        matches = [
            {
                "match_key": "2026s_qm1", "event_key": "2026s", "comp_level": "qm",
                "set_number": 1, "match_number": 1, "label": "Quals 1", "sort_order": 1001,
                "red_teams": [112, 111, 113], "blue_teams": [114, 115, 116],
                "red_score": 240, "blue_score": 100, "winner": "red", "status": "completed",
                "has_video": True, "video_key": "JwxVX_YtTQw",
            },
            {
                "match_key": "2026s_qm2", "event_key": "2026s", "comp_level": "qm",
                "set_number": 1, "match_number": 2, "label": "Quals 2", "sort_order": 1002,
                "red_teams": [111, 114, 116], "blue_teams": [112, 113, 115],
                "red_score": 190, "blue_score": 130, "winner": "red", "status": "completed",
                "has_video": False, "video_key": "",
            },
        ]
        pr = frc_api.compute_power_ratings_from_matches(matches)
        self.assertEqual(len(pr), 6)
        self.assertIn("dpr", pr[111])
        self.assertIn("ccwm", pr[111])
        self.assertGreater(pr[111]["ccwm"], pr[115]["ccwm"])

        teams = {
            tn: {"teamnum": tn, "nickname": "", "official_rank": idx + 1, "wins": 2, "losses": 0, "ties": 0, "opr": pr[tn]["opr"]}
            for idx, tn in enumerate([111, 112, 113, 114, 115, 116])
        }
        db.save_event_bundle({
            "event": {"event_key": "2026s", "name": "Strategy Test", "year": 2026},
            "teams": teams,
            "matches": matches,
            "sources": ["Test"],
        }, db_path=self.db_path)

        # Set and clear highlighted team
        st = self.client.post("/api/settings/my_team", json={"myTeam": 112})
        self.assertEqual(st.status_code, 200)
        self.assertEqual(st.get_json()["myTeam"], 112)
        self.assertEqual(self.client.post("/api/settings/my_team", json={"myTeam": -5}).status_code, 400)
        clr_t = self.client.post("/api/settings/my_team", json={"myTeam": ""})
        self.assertEqual(clr_t.status_code, 200)
        self.assertIsNone(clr_t.get_json()["myTeam"])

        # 3v3 matchup returns numeric comparison rows and phase battle
        sm = self.client.post("/api/strategy/matchup", json={"matchKey": "2026s_qm1", "myTeam": 112})
        self.assertEqual(sm.status_code, 200)
        sbody = sm.get_json()
        self.assertEqual(sbody["mySide"], "red")
        self.assertGreater(sbody["blendedRedWinProb"], 50.0)
        self.assertGreaterEqual(len(sbody["comparisonRows"]), 5)
        self.assertTrue(any(p["key"] == "ccwm" for p in sbody["phaseBattle"]))

        # Partner synergy defaults to #1 team when unset and accepts explicit captain
        syn_default = self.client.get("/api/strategy/synergy?mode=first")
        self.assertEqual(syn_default.status_code, 200)
        self.assertEqual(syn_default.get_json()["myTeam"], 111)

        syn1 = self.client.get("/api/strategy/synergy?team=112&mode=first")
        self.assertEqual(syn1.status_code, 200)
        syn1_body = syn1.get_json()
        self.assertEqual(syn1_body["myTeam"], 112)
        self.assertTrue(all(c["teamnum"] != 112 for c in syn1_body["candidates"]))
        self.assertGreaterEqual(len(syn1_body["candidates"]), 5)

        syn2 = self.client.get("/api/strategy/synergy?team=112&mode=second")
        self.assertEqual(syn2.status_code, 200)
        self.assertEqual(syn2.get_json()["mode"], "second")

        # Outlier flagging and exclusion updates averages
        rec_good = "YOURNAME: Scout 1\nTEAMNUM: 299\nMATCHNUM: 1\nCOLOR: Red\nTELECORAL4: 10\n"
        rec_dead = "YOURNAME: Scout 1\nTEAMNUM: 299\nMATCHNUM: 2\nCOLOR: Blue\nTELECORAL4: 0\n"
        self.client.post("/api/upload", json={"rawText": rec_good + "\n---\n" + rec_dead})
        recs = [r for r in self.client.get("/api/records").get_json()["records"] if r["teamnum"] == 299]
        dead_rec = next(r for r in recs if r["matchnum"] == 2)
        self.assertEqual(self.client.post(f"/api/records/{dead_rec['id']}/outlier", json={"isOutlier": True}).status_code, 200)

        ov_all = self.client.get("/api/overview").get_json()["overview"]
        ov_clean = self.client.get("/api/overview?exclude_outliers=1").get_json()["overview"]
        t_all = next(t for t in ov_all["teams"] if t["teamnum"] == 299)
        t_clean = next(t for t in ov_clean["teams"] if t["teamnum"] == 299)
        self.assertEqual(t_all["primaryMean"], 25.0)
        self.assertEqual(t_clean["primaryMean"], 50.0)

    def test_overview_includes_team_meta_and_seed_excludes_dnp(self):
        # Save meta on an unscouted team and mark a scouted team DNP
        res_un = self.client.put("/api/teams/999/meta", json={
            "nickname": "Unscouted Bot",
            "tier": "A",
            "tags": ["Auto"],
            "pitNotes": "Clean swerve",
        })
        self.assertEqual(res_un.status_code, 200)

        ov = self.client.get("/api/overview").get_json()
        self.assertIn("teamMeta", ov)
        self.assertIn("999", ov["teamMeta"])
        self.assertEqual(ov["teamMeta"]["999"]["tier"], "A")
        self.assertEqual(ov["teamMeta"]["999"]["pitNotes"], "Clean swerve")

        # Mark an existing scouted team as DNP and verify Auto-Rank seed excludes it
        first_team = ov["overview"]["teams"][0]["teamnum"]
        self.assertEqual(
            self.client.put(f"/api/teams/{first_team}/meta", json={"tier": "DNP"}).status_code,
            200,
        )
        pl_id = ov["pickLists"][0]["id"]
        seeded = self.client.post(f"/api/pick_lists/{pl_id}/seed", json={}).get_json()["pickList"]
        seeded_nums = [it["teamnum"] for it in seeded["items"]]
        self.assertNotIn(first_team, seeded_nums)
        self.assertGreaterEqual(len(seeded_nums), 1)


if __name__ == "__main__":
    unittest.main()
