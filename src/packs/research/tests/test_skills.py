import os
import re
import unittest

from _load import ROOT

SKILLS_DIR = os.path.join(ROOT, "skills")
SKILLS = ["research-parity", "research-recon", "research-uicheck", "research-voices"]


def frontmatter(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    return (m.group(1) if m else ""), text


class Skills(unittest.TestCase):
    def test_the_four_skill_folders(self):
        found = sorted(d for d in os.listdir(SKILLS_DIR)
                       if os.path.isfile(os.path.join(SKILLS_DIR, d, "SKILL.md")))
        self.assertEqual(found, sorted(SKILLS))

    def test_frontmatter_name_and_description(self):
        for s in SKILLS:
            fm, text = frontmatter(os.path.join(SKILLS_DIR, s, "SKILL.md"))
            self.assertIn("name: %s\n" % s, fm + "\n", s)
            self.assertRegex(fm, r"description: ", s)
            self.assertGreater(len(fm), 200, "%s description is too thin" % s)
            self.assertGreater(len(text.splitlines()), 60, s)

    def test_no_clone_pipeline_words(self):
        bad = re.compile(r"stripe|next\.js|replica/", re.I)
        hits = []
        for dirpath, dirnames, filenames in os.walk(SKILLS_DIR):
            dirnames[:] = [d for d in dirnames if d != "__pycache__"]
            for fn in filenames:
                path = os.path.join(dirpath, fn)
                with open(path, encoding="utf-8") as fh:
                    if bad.search(fh.read()):
                        hits.append(os.path.relpath(path, SKILLS_DIR))
        self.assertEqual(hits, [])

    def test_no_em_dashes_anywhere(self):
        bad = []
        for root in (SKILLS_DIR, os.path.join(ROOT, "tests")):
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames if d != "__pycache__"]
                for fn in filenames:
                    if fn.endswith((".md", ".py", ".json", ".csv")):
                        path = os.path.join(dirpath, fn)
                        with open(path, encoding="utf-8") as fh:
                            if chr(0x2014) in fh.read():
                                bad.append(os.path.relpath(path, ROOT))
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
