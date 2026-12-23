"""What a pass of each check in this folder covers: each case runs a copy of the check in a temporary git
repository, offline."""

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_sync_spec = importlib.util.spec_from_file_location("sync_agents", ROOT / "scripts/sync-agents.py")
sync = importlib.util.module_from_spec(_sync_spec)
_sync_spec.loader.exec_module(sync)
# Git without the developer's own config, whose global excludes could hide the test files.
GIT_ENV = sync.git_env(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
MACHINE_PATH = "/" + "home/synthetic-user/data"  # built here so absolute_paths.py passes on this file
TERM = "Zebulon" + "Quartz"  # a stand-in personal term, built so it never sits in a file whole
# Made-up private folders: "notes/" and "minutes/" dated, "notes/" a folder of studies, "plans/" neither.
MANIFEST = "notes/ dated studies\nminutes/ dated\nplans/\n[words]\nhushword\n[allow]\n"
# Ruling-shaped words, a date and a dated name, built so boundary.py passes on this file.
RULING, KEY, QUARTER, SHORT = "Q" + "12", "F" + "10", "Q" + "3", "F" + "1"
DAY = "2026-01-05"
REPO = "https://github.com/example-org/example-private"  # a fictional repository
STUDY = DAY + "-x"


class ChecksTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "repo"
        self.home = Path(tmp.name) / "home"
        (self.repo / "scripts/checks").mkdir(parents=True)
        for name in ("sync-agents.py", "checks/boundary.py", "checks/links.py", "checks/section_size.py",
                     "checks/absolute_paths.py", "checks/personal.py", "checks/frontmatter.py", "checks/agents_pairs.py",
                     "checks/generated_current.py", "checks/prefix_budget.py", "checks/secret_scan.py",
                     "checks/bootstrap_copies.py"):
            shutil.copy(ROOT / "scripts" / name, self.repo / "scripts" / name)
        subprocess.run(["git", "init", "-q"], cwd=self.repo, env=GIT_ENV, check=True)
        self.write("scripts/boundary.txt", MANIFEST)

    def write(self, path: str, text: str) -> None:
        (self.repo / path).parent.mkdir(parents=True, exist_ok=True)
        (self.repo / path).write_text(text)

    def run_check(self, name: str, ci: bool = False, tree: Path | None = None,
                  private_tree: Path | None = None) -> subprocess.CompletedProcess:
        env = {k: v for k, v in GIT_ENV.items() if k not in ("CI", "YOURTERMS_TREE", "YOURTERMS_PRIVATE_TREE")}  # the same result everywhere
        env |= {"YOURTERMS_HOME": str(self.home), **({"CI": "1"} if ci else {})}
        env |= {"YOURTERMS_TREE": str(tree)} if tree else {}
        env |= {"YOURTERMS_PRIVATE_TREE": str(private_tree)} if private_tree else {}
        return subprocess.run([sys.executable, str(self.repo / "scripts/checks" / name)], capture_output=True,
                              text=True, env=env)

    def test_link_target_must_be_in_the_non_ignored_inventory(self):
        self.write(".gitignore", "/scratch/\n")
        self.write("scratch/answer.md", "ignored\n")
        self.write("docs/facts.md", "# Facts\n")
        cases = [  # (link target from docs/use.md, expected exit code)
            ("../scratch/answer.md", 1),
            ("facts.md", 0),
            ("../docs/", 0),
        ]
        for target, code in cases:
            with self.subTest(target):
                self.write("docs/use.md", f"[link]({target})\n")
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_member_pages_link_only_within_help(self):
        self.write("docs/facts.md", "# Facts\n")
        self.write("help/README.md", "[use](use.md)\n")
        cases = [  # (link target from help/use.md, expected exit code)
            ("README.md", 0),
            ("./", 0),
            ("../docs/facts.md", 1),
            ("https://github.com/example-org/example/blob/main/docs/facts.md", 0),
        ]
        for target, code in cases:
            with self.subTest(target):
                self.write("help/use.md", f"[link]({target})\n")
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_link_fragment_must_match_a_heading_slug_in_the_target(self):
        self.write("docs/facts.md", "# Facts\n## Step 3: the `rule`\n## Notes\n## Notes\n## Notes-1\n```\n## Fenced\n```\n")
        cases = [  # (link from docs/use.md, expected exit code)
            ("facts.md#step-3-the-rule", 0),
            ("facts.md#notes-1", 0),
            ("facts.md#notes-1-1", 0),  # GitHub skips a numbered form an earlier heading took
            ("#own-heading", 0),
            ("facts.md#missing", 1),
            ("facts.md#fenced", 1),
            ("#missing", 1),
        ]
        for target, code in cases:
            with self.subTest(target):
                self.write("docs/use.md", f"# Own heading\n[link]({target})\n")
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_links_in_fenced_code_are_skipped_only_until_the_opening_fence_closes(self):
        # A fence closes only on a bare run of its own character at least as long (CommonMark), so a
        # ```` example may show a ``` block; toggling on any ``` misread such examples both ways.
        self.write("docs/facts.md", "# Facts\n")
        cases = [  # (docs/use.md text, expected exit code)
            ("````markdown\n```\n[x](missing.md)\n```\n[y](gone.md)\n````\n[real](facts.md)\n", 0),
            ("````markdown\n```text\n````\n[real](missing.md)\n", 1),
            ("~~~\n```\n~~~\n[real](missing.md)\n", 1),
            ("```\n``` not a close\n[x](missing.md)\n```\n[real](facts.md)\n", 0),
            # ```code``` on its own line is an inline span, not a fence, so the link after it is checked
            ("```one```\n\n```two```\n\n[real](missing.md)\n", 1),
        ]
        for text, code in cases:
            with self.subTest(text):
                self.write("docs/use.md", text)
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_checks_read_the_tree_yourterms_tree_names(self):
        other = self.repo.parent / "other"
        (other / "scripts").mkdir(parents=True)
        (other / "scripts/boundary.txt").write_text(MANIFEST)
        (other / "a.md").write_text("[link](missing.md)\n")
        subprocess.run(["git", "init", "-q"], cwd=other, env=GIT_ENV, check=True)
        self.assertEqual(self.run_check("links.py").returncode, 0)
        result = self.run_check("links.py", tree=other)
        self.assertEqual((result.returncode, result.stdout), (1, "a.md:1: broken link (missing or ignored target): missing.md\n"))

    def test_links_in_dated_folders_are_checked_but_saved_web_pages_are_not(self):
        cases = [  # (path, expected exit code)
            (f"notes/{STUDY}/note.md", 1),
            (f"minutes/{STUDY}.md", 1),
            (f"notes/{STUDY}/sources/page.md", 0),
            ("minutes/board/sources/plan.md", 1),  # sources/ in a dated folder that holds no studies
            ("apps/runner/sources/page.md", 1),
        ]
        for path, code in cases:
            with self.subTest(path):
                self.write(path, "[link](missing.md)\n")
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)
                (self.repo / path).unlink()

    def test_readme_must_link_docs_beside_it_except_in_dated_folders(self):
        cases = [  # (folder, expected exit code)
            ("docs", 1),
            (f"notes/{STUDY}", 0),
        ]
        for folder, code in cases:
            with self.subTest(folder):
                self.write(f"{folder}/README.md", "# Index\n")
                self.write(f"{folder}/note.md", "# Note\n")
                result = self.run_check("links.py")
                self.assertEqual(result.returncode, code, result.stdout)
                shutil.rmtree(self.repo / folder.split("/")[0])

    def test_section_over_16_kb_fails_outside_dated_folders(self):
        self.write(".gitignore", "scratch/\n")
        body = "x" * 9000 + "\n"
        cases = [  # (path, file text, expected exit code)
            ("docs/long.md", f"# A\n{body}{body}", 1),
            ("docs/long.md", f"# A\n{body}### B\n{body}", 0),
            ("docs/long.md", f"# A\n{body}#### B\n{body}", 1),
            ("docs/long.md", f"# A\n{body}```\n### B\n```\n{body}", 1),
            ("docs/long.md", f"# A\n{body}````\n```\n### B\n```\n````\n{body}", 1),
            ("docs/long.md", f"# A\n```\n{body}{body}", 1),
            ("plans/offering.md", f"# A\n{body}{body}", 1),
            ("notes/AGENTS.md", f"# A\n{body}{body}", 1),
            ("scratch/log.md", f"# A\n{body}{body}", 0),
            ("notes/long.md", f"# A\n{body}{body}", 0),
            ("minutes/long.md", f"# A\n{body}{body}", 0),
        ]
        for path, text, code in cases:
            with self.subTest(path=path, text=text[-40:]):
                self.write(path, text)
                result = self.run_check("section_size.py")
                self.assertEqual(result.returncode, code, result.stdout)
                (self.repo / path).unlink()

    def test_absolute_path_is_found_in_a_large_text_file_and_not_printed(self):
        cases = [  # (file text, expected exit code)
            ("x" * 2_000_001 + f"\n{MACHINE_PATH}\n", 1),
            ("x" * 2_000_001 + "\n", 0),
        ]
        for text, code in cases:
            with self.subTest(code=code):
                self.write("large.txt", text)
                result = self.run_check("absolute_paths.py")
                self.assertEqual(result.returncode, code, result.stdout)
                self.assertNotIn("synthetic-user", result.stdout)

    def test_absolute_path_allows_only_the_agent_computers_own_home(self):
        cases = [  # (file text, expected exit code)
            ("dst=/" + "home/box\n", 0),
            ("/" + "home/box/kept\n", 0),
            ("/" + "home/boxer/data\n", 1),
        ]
        for text, code in cases:
            with self.subTest(text=text):
                self.write("a.txt", text)
                self.assertEqual(self.run_check("absolute_paths.py").returncode, code)

    def test_personal_check_passes_with_a_notice_when_the_list_is_absent(self):
        self.write("docs/a.md", f"{TERM}\n")
        result = self.run_check("personal.py")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(len(result.stdout.splitlines()), 1)
        self.assertIn("skipped", result.stdout)

    def test_personal_check_finds_a_term_and_never_prints_it(self):
        (self.home / "config").mkdir(parents=True)
        (self.home / "config/personal-terms.txt").write_text(f"# my terms\n\n{TERM.lower()}\n")
        cases = [  # (path, text, expected exit code, expected output fragment)
            ("docs/a.md", f"Intro\nBy {TERM}\n", 1, "docs/a.md:2: personal term on line 3 of personal-terms.txt"),
            (f"docs/{TERM}.md", "Clean\n", 1, "a file whose path holds a personal term"),
            (f"notes/{STUDY}/sources/page.md", f"{TERM}\n", 0, ""),
            ("minutes/board/sources/plan.md", f"{TERM}\n", 1, "minutes/board/sources/plan.md:1: "),
            ("apps/runner/sources/config.ts", f"{TERM}\n", 1, "apps/runner/sources/config.ts:1: "),
            ("docs/a.md", "Clean\n", 0, ""),
            ("site/about.md", f"{TERM}\n", 0, ""),
            ("site-old/about.md", f"{TERM}\n", 1, "site-old/about.md:1: "),
        ]
        self.write("scripts/published.txt", "# The company website shows its founder.\nsite/\n")
        for path, text, code, fragment in cases:
            with self.subTest(path=path):
                self.write(path, text)
                result = self.run_check("personal.py")
                self.assertEqual(result.returncode, code, result.stdout)
                self.assertIn(fragment, result.stdout)
                self.assertNotIn(TERM.lower(), (result.stdout + result.stderr).lower())
                (self.repo / path).unlink()

    def test_frontmatter_of_skills_agents_and_rules(self):
        good_rule = '---\ndescription: "Rule."\npaths:\n  - "docs/**"\n---\n\n# Rule\n'
        good_skill = '---\nname: tidy\ndescription: "Tidies."\n---\n\n# Tidy\n'
        good_agent = '---\nname: checker\ndescription: "Checks."\n---\n\nCheck it.\n'
        cases = [  # (rule, skill, agent, expected exit code)
            (good_rule, good_skill, good_agent, 0),
            ('---\ndescription: "Rule."\n---\n\n# Rule\n', good_skill, good_agent, 1),  # no `paths`
            (good_rule, good_skill.replace("name: tidy", "name: other"), good_agent, 1),  # name is not the folder
            (good_rule, good_skill, good_agent.replace('"Checks."', "Checks: things"), 1),  # unquoted colon
            (good_rule, good_skill, good_agent.replace("Check it.", ""), 1),  # empty prompt body
            (good_rule, good_skill.replace("---\n\n", "model: x\n---\n\n"), good_agent, 1),  # unexpected key
        ]
        for rule, skill, agent, code in cases:
            with self.subTest(rule=rule, skill=skill, agent=agent):
                self.write(".agents/rules/docs.md", rule)
                self.write(".agents/skills/tidy/SKILL.md", skill)
                self.write(".agents/agents/checker.md", agent)
                result = self.run_check("frontmatter.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_every_agents_md_has_a_bare_claude_md_shim_and_back(self):
        cases = [  # ({path: text}, expected exit code)
            ({"AGENTS.md": "# Root\n", "CLAUDE.md": "@AGENTS.md\n"}, 0),
            ({"AGENTS.md": "# Root\n"}, 1),
            ({"AGENTS.md": "# Root\n", "CLAUDE.md": "@AGENTS.md\nAlso read this.\n"}, 1),
            ({"docs/CLAUDE.md": "@AGENTS.md\n"}, 1),
        ]
        for files, code in cases:
            with self.subTest(files=files):
                for path, text in files.items():
                    self.write(path, text)
                result = self.run_check("agents_pairs.py")
                self.assertEqual(result.returncode, code, result.stdout)
                for path in files:
                    (self.repo / path).unlink()

    def test_generated_files_must_be_current_and_ci_checks_only_tracked_ones(self):
        rule = '---\ndescription: "Rule."\npaths:\n  - "docs/**"\n---\n\n# Rule\n'
        self.write("AGENTS.md", "# Root\n\n<!-- BEGIN GENERATED INDEX -->\n<!-- END GENERATED INDEX -->\n")
        self.write(".agents/rules/docs.md", rule)
        subprocess.run([sys.executable, str(self.repo / "scripts/sync-agents.py"), "--quiet"], cwd=self.repo,
                       env={**GIT_ENV, "YOURTERMS_HOME": str(self.home)}, check=True, capture_output=True)
        for ci in (False, True):
            with self.subTest("current", ci=ci):
                self.assertEqual(self.run_check("generated_current.py", ci).returncode, 0)
        # A CI checkout has no ignored harness folders, so a missing generated file fails only locally.
        (self.repo / ".claude/rules/docs.md").unlink()
        for ci, code in ((False, 1), (True, 0)):
            with self.subTest("generated file missing", ci=ci):
                self.assertEqual(self.run_check("generated_current.py", ci).returncode, code)
        # A rule added without `just sync` leaves the tracked root index stale, which fails in both.
        self.write(".agents/rules/more.md", rule)
        for ci in (False, True):
            with self.subTest("index stale", ci=ci):
                self.assertEqual(self.run_check("generated_current.py", ci).returncode, 1)

    def test_bootstrap_copies_must_equal_the_keys_and_the_machine_steps_gvisor_lines(self):
        keys = '{"latest": ["ssh-ed25519 AAAAlatest a"], "stable": ["ssh-ed25519 AAAAstable s"]}\n'
        signers = 'yourterms-latest namespaces="yourterms-latest" ssh-ed25519 AAAAlatest a\nyourterms-stable namespaces="yourterms-stable" ssh-ed25519 AAAAstable s\n'
        page = "### What the machine needs first\n\n- Docker:\n\n  ```sh\n  sudo apt-get install -y docker.io\n  sudo runsc install\n  ```\n"
        cases = [  # (signers, printed gVisor lines, page, expected exit code)
            (signers, "  sudo runsc install\n", page, 0),
            (signers.replace("AAAAstable", "AAAAother"), "  sudo runsc install\n", page, 1),
            (signers, "  sudo runsc install --old\n", page, 1),
            (signers, "  sudo runsc install\n", page.replace("### What", "### Before"), 1),
        ]
        for signed, printed, text, code in cases:
            with self.subTest(signed=signed, printed=printed, page=text):
                self.write("packages/protocol/src/release-key.json", keys)
                self.write("help/installing.md", text)
                self.write("apps/runner/release/bootstrap.sh",
                           f"signers() {{\n\tcat <<'EOF'\n{signed}EOF\n}}\n\t[ -z \"$gvisor\" ] || cat <<'EOF'\n{printed}EOF\n")
                result = self.run_check("bootstrap_copies.py")
                self.assertEqual(result.returncode, code, result.stdout)

    def test_prefix_budget_fails_over_the_budget_or_when_the_prefix_cannot_be_measured(self):
        cases = [  # (what the measuring script does, expected exit code)
            ('console.log(JSON.stringify({ system: 1000, tools: 2000 }));', 0),
            ('console.log(JSON.stringify({ system: 1000, tools: 1e9 }));', 1),
            ('throw new Error("no prompts");', 1),
        ]
        for script, code in cases:
            with self.subTest(script):
                self.write("apps/runner/scripts/prefix-size.ts", script + "\n")
                result = self.run_check("prefix_budget.py")
                self.assertEqual(result.returncode, code, result.stdout)
                if code:
                    self.assertTrue(result.stdout.startswith("apps/runner/scripts/prefix-size.ts:1: "), result.stdout)

    def test_secret_scan_allowlist_skips_no_whole_file(self):
        # A path in an allowlist skips a whole file unless the allowlist also needs a regex or stopword
        # to match, and every file here is ours to scan.
        path = "paths = ['^src/a\\.test\\.ts$']\n"
        skips = (".betterleaks.toml:2: allowlist path '^src/a\\\\.test\\\\.ts$' skips the whole file; "
                 'add condition = "AND" with a regex or stopword\n')
        cases = [  # (the allowlist after its header, expected exit code, expected output)
            (path + "regexes = ['key = ']\ncondition = \"AND\"\n", 0, ""),
            (path + "stopwords = ['example']\ncondition = \"AND\"\n", 0, ""),
            (path + "regexes = ['key = ']\n", 1, skips),  # OR, the default: the path alone skips the file
            (path + "condition = \"AND\"\n", 1, skips),  # AND with nothing else to match
            ("regexes = ['key = ']\n", 0, ""),  # no path, so no whole file
        ]
        for allowlist, code, output in cases:
            with self.subTest(allowlist):
                self.write(".betterleaks.toml", f"[[allowlists]]\n{allowlist}")
                result = self.run_check("secret_scan.py")
                self.assertEqual((result.returncode, result.stdout), (code, output))

    def test_boundary_fails_citations_of_private_material_but_not_look_alikes(self):
        # The manifest names everything it forbids, so each passing case also shows it is not checked.
        self.write("scripts/boundary.txt", "notes/\nplans/\ndocs/secret-plan.md\n[words] about them\nhushword\n"
                   f"[allow] path and phrase\nsrc/sample.ts  report {QUARTER} total\nsrc/keys.ts  {KEY} opens\n")
        cases = [  # (path, file text, expected exit code)
            ("docs/a.md", "See plans/x.md.\n", 1),
            ("docs/a.md", "[x](../plans/x.md)\n", 1),
            ("docs/a.md", "The path `/plans/x.md`.\n", 1),
            ("docs/a.md", "paths = ['^plans/']\n", 1),
            ("docs/a.md", "[x](secret-plan.md)\n", 1),  # a private file by its bare name, as a relative link writes it
            ("docs/a.md", "[x](../docs/../plans/x.md)\n", 1),  # a link whose ../ cancels a folder
            ("docs/a.md", "[x]: ../docs/../plans/x.md\n", 1),
            ("docs/a.md", "[x](sub/../secret-plan.md)\n", 1),
            ("docs/a.md", "The file `docs/../plans/x.md`.\n", 1),
            ("docs/a.md", "[x](../src/../docs/b.md) and ../src/x\n", 0),
            ("docs/a.md", "From ../example-sibling/plans/AGENTS.md\n", 1),  # into a sibling's private path
            ("docs/a.md", "See ..\\example-sibling\\notes\\a.md\n", 1),
            ("docs/a.md", "[x](../../example-sibling/plans/x.md)\n", 1),
            ("docs/a.md", "From ../example-sibling/src/plans/x.md and ../plans-old/x.md\n", 0),  # nested, not private
            ("docs/a.md", f"The ruling #{RULING}.\n", 1),
            ("src/a.css", "a { color: #F1F1F1; }\n", 0),
            ("docs/a.md", "See docs/secret-plan.md.\n", 1),
            ("docs/a.md", "See docs/secret-plan.mdx and [x](secret-plan.mdx).\n", 0),  # a public file, not a prefix
            ("docs/secret-plan.mdx", f"See {RULING}.\n", 1),  # checked: only the exact file is private
            ("docs/a.md", f"As the {STUDY} study found.\n", 1),  # a dated name, as studies and records are named
            ("src/a.ts", f'// See "{STUDY}/notes.md".\n', 1),
            ("docs/a.md", f"As ruled on {DAY}.\n", 1),
            ("docs/a.md", f"The {DAY} decision holds.\n", 1),
            ("docs/a.md", f"Read {DAY}.\n", 0),
            ("docs/a.md", f"See {RULING}/{QUARTER}.\n", 1),
            ("src/keys.ts", f"// {KEY} opens the menu (ruling {SHORT}).\n", 1),  # an ID inside an allowed phrase's text
            ("src/keys.ts", f"// {KEY} opens the menu, as {KEY} did.\n", 1),  # the phrase allows only its own ID
            ("src/keys.ts", f"// {KEY} opens the menu.\n", 0),
            ("docs/a.md", "A HushWord here.\n", 1),
            ("src/a.ts", f"// Keeps the order ({RULING}).\n", 1),
            ("src/a.test.ts", f'it("keeps the order, {RULING}", () => {{}});\n', 1),
            ("docs/a.md", f"Ruled in {RULING}.\n", 1),
            ("docs/a.md", f"Ruled in {RULING}–{QUARTER}.\n", 1),
            ("src/b.ts", f'const text = "report {QUARTER} total";\n', 1),  # an allow entry holds in its own file only
            ("src/a.ts", f"// Shift+{KEY} opens the menu.\n", 0),
            ("src/a.ts", f"// The sum a+{RULING}.\n", 1),  # + alone is no key
            ("src/a.ts", f'const key = "{KEY}";\n', 1),  # a quoted value too needs an [allow] phrase
            ("docs/a.md", f'Ruling "{RULING}" holds.\n', 1),
            ("docs/a.md", f'Ruling: "{RULING}" applies here.\n', 1),
            ("docs/a.md", f'See the ruling ("{RULING}").\n', 1),
            ("docs/a.md", f'Ruling: "{RULING}/181"\n', 1),
            ("docs/a.md", f"As decided in {RULING}/181.\n", 1),  # a run whose later items drop the letter
            ("docs/a.md", f"[x]({REPO}/blob/main/plans/x.md)\n", 1),  # another repository's private path
            ("docs/a.md", f"See {REPO}/blob/main/notes/a.md.\n", 1),
            ("docs/a.md", f"<{REPO}/tree/main/plans>\n", 1),
            ("docs/a.md", "[x]: https://raw.githubusercontent.com/example-org/example-private/main/plans/x.md\n", 1),
            ("docs/a.md", "https://raw.githubusercontent.com/example-org/example-private/refs/heads/main/plans/x.md\n", 1),
            ("docs/a.md", f"[x]({REPO}/blob/release/2027/notes/a.md)\n", 1),  # a ref with slashes
            ("docs/a.md", f"<{REPO}/blob/fix(chat)-compaction/notes/a.md>\n", 1),  # a ref with parentheses
            ("docs/a.md", f"[x]({REPO}/tree/fix(chat)-compaction/plans)\n", 1),
            ("docs/a.md", f"[x]({REPO}/blob/main/src/planning/x.md) and https://example.com/plans/x.md\n", 0),
            ("docs/a.md", "See plans\\x.md and ..\\plans\\y.md.\n", 1),  # a Windows path
            ("docs/a.md", "The file C:\\work\\src\\plans\\x.md.\n", 0),
            ("src/sample.ts", f'const text = "the report {QUARTER} total, in euro";\n', 0),
            ("docs/a.md", '# H1\n<path d="M5 20"/> on DeepSeek V4 at 2026-01-01T00:00, code R00\n', 0),
            ("docs/a.md", "apps/plans/x and subplans/ are not the private folder\n", 0),
        ]
        for path, text, code in cases:
            with self.subTest(path=path, text=text):
                self.write(path, text)
                result = self.run_check("boundary.py")
                self.assertEqual(result.returncode, code, result.stdout)
                (self.repo / path).unlink()

    def private_tree(self) -> Path:
        """A made-up private tree beside the repository, and a branch with no commits of its own yet."""
        private = self.repo.parent / "private"
        (private / "scripts").mkdir(parents=True)
        (private / "scripts/boundary.txt").write_text("notes/ dated\napps/site/\ndocs/plan.md\n[words]\nsecretword\n")
        self.git("commit", "-q", "--allow-empty", "-m", "Start")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        return private

    def git(self, *args: str) -> None:
        env = {**GIT_ENV, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
               "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        subprocess.run(["git", *args], cwd=self.repo, env=env, check=True, capture_output=True)

    def test_boundary_adds_the_manifest_of_the_private_tree_named(self):
        private = self.private_tree()
        cases = [  # (a line in docs/a.md, expected exit code with the private tree named)
            ("Use apps/site/index.html.", 1),
            ("Use apps\\site\\index.html.", 1),
            ("[plan](plan.md)", 1),
            ("[site](https://github.com/o/r/tree/main/apps/site)", 1),
            ("A SecretWord here.", 1),
            ("Use apps/sites/ and docs/plan.mdx.", 0),
        ]
        for line, code in cases:
            with self.subTest(line=line):
                self.write("docs/a.md", line + "\n")
                self.assertEqual(self.run_check("boundary.py").returncode, 0)
                self.assertEqual(self.run_check("boundary.py", private_tree=private).returncode, code)
        # This manifest lists its own entries, which it may name, but a comment may not name the private tree's.
        self.write("docs/a.md", "Clean.\n")
        self.assertEqual(self.run_check("boundary.py", private_tree=private).returncode, 0)
        self.write("scripts/boundary.txt", MANIFEST + "# See apps/site/ for the rest.\n")
        result = self.run_check("boundary.py", private_tree=private)
        self.assertEqual(result.stdout, f"scripts/boundary.txt:{MANIFEST.count(chr(10)) + 1}: names private material: apps/site\n")

    def test_boundary_reads_the_private_tree_from_the_per_machine_folder(self):
        # Then every check on the machine knows it, those run by agents and reviewers included.
        private = self.private_tree()
        self.write("docs/a.md", "A secretword here.\n")
        self.assertEqual(self.run_check("boundary.py").returncode, 0)
        (self.home / "config").mkdir(parents=True)
        (self.home / "config/private-tree").write_text(f"{private}\n")
        self.assertEqual(self.run_check("boundary.py").stdout, "docs/a.md:1: cites private material: secretword\n")

    def test_boundary_checks_the_branch_commit_messages_with_a_private_tree(self):
        private = self.private_tree()
        self.git("commit", "-q", "--allow-empty", "-m", "Fix the toolbar\n\nAs the secretword plan says.")
        result = self.run_check("boundary.py", private_tree=private)
        self.assertRegex(result.stdout, r"^commit [0-9a-f]{12}:3: cites private material: secretword\n$")
        # Without a private tree, as in CI, commit messages are not read.
        self.assertEqual(self.run_check("boundary.py").returncode, 0)
        # Commits already on main are not this branch's.
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.assertEqual(self.run_check("boundary.py", private_tree=private).returncode, 0)
        # Nor has a checkout without origin/main, as CI makes of a pinned commit, a branch to publish.
        self.git("commit", "-q", "--allow-empty", "-m", "The secretword again.")
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        self.assertEqual(self.run_check("boundary.py", private_tree=private).returncode, 0)

    def test_boundary_passes_a_key_name_in_a_commit_message(self):
        # The app's menu key, which files may name only through their own [allow] lines, is no ruling.
        private = self.private_tree()
        self.git("commit", "-q", "--allow-empty", "-m", "Open the application menu with " + KEY)
        result = self.run_check("boundary.py", private_tree=private)
        self.assertEqual((result.returncode, result.stdout), (0, ""))

    def test_boundary_checks_text_on_stdin(self):
        private = self.private_tree()
        self.write("docs/a.md", "A secretword in a file is not this run's.\n")
        env = {**GIT_ENV, "YOURTERMS_HOME": str(self.home), "YOURTERMS_PRIVATE_TREE": str(private)}
        env.pop("YOURTERMS_TREE", None)
        cases = [("Fix the toolbar\n\nNothing private.\n", 0, ""),
                 # A key name, a quarter or a date in a message is not a ruling: only the manifests' names count.
                 ("Open the application menu with " + KEY + "\n\nAs " + RULING + " planned on " + DAY + ".\n", 0, ""),
                 ("Fix the toolbar\n\nSee apps/site/ and the secretword.\n", 1,
                  "-:3: cites private material: apps/site/\n-:3: cites private material: secretword\n")]
        for text, code, out in cases:
            with self.subTest(text):
                result = subprocess.run([sys.executable, str(self.repo / "scripts/checks/boundary.py"), "--text"],
                                        input=text, capture_output=True, text=True, env=env)
                self.assertEqual((result.returncode, result.stdout), (code, out))

    def test_boundary_fails_any_file_under_a_private_path(self):
        self.write("scripts/boundary.txt", "plans/\ndocs/secret-plan.md\n[words]\nhushword\n[allow]\n")
        cases = [  # (path, expected exit code)
            ("plans/x.md", 1),
            ("plans/a/b/c.txt", 1),
            ("docs/secret-plan.md", 1),
            ("docs/secret-plan.mdx", 0),
            ("docs/plans/x.md", 0),
        ]
        for path, code in cases:
            with self.subTest(path):
                self.write(path, "Clean text.\n")
                result = self.run_check("boundary.py")
                (self.repo / path).unlink()
                self.assertEqual(result.returncode, code, result.stdout)
                if code:
                    self.assertEqual(result.stdout, f"{path}: private material in this repository\n")


if __name__ == "__main__":
    unittest.main()
