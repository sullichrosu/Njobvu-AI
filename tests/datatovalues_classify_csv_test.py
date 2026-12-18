import csv
import os
import shutil
import sys
import tempfile
import unittest

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "controllers", "inference")))

import datatovalues


class TestClassifyInferenceCsvs(unittest.TestCase):
    def setUp(self):
        self.dest_dir = tempfile.mkdtemp()
        self.labels_dir = os.path.join(self.dest_dir, "labels")
        os.makedirs(self.labels_dir)

    def tearDown(self):
        shutil.rmtree(self.dest_dir)

    def _create_image_and_labels(self, img_name, label_lines):
        with open(os.path.join(self.dest_dir, img_name), "wb") as f:
            f.write(b"fake-image-bytes")
        stem = os.path.splitext(img_name)[0]
        with open(os.path.join(self.labels_dir, f"{stem}.txt"), "w") as f:
            f.write("\n".join(label_lines) + "\n")

    def test_classify_outputs_top1_in_detections_and_top5_in_all(self):
        self._create_image_and_labels(
            "cat.jpg",
            [
                "0.7500 cat",
                "0.1500 dog",
                "0.0500 fox",
                "0.0300 wolf",
                "0.0200 bear",
            ],
        )
        self._create_image_and_labels(
            "dog.jpg",
            [
                "0.1000 cat",
                "0.8000 dog",
                "0.0500 fox",
                "0.0300 wolf",
                "0.0200 bear",
            ],
        )

        class_names = ["cat", "dog", "fox", "wolf", "bear"]
        _, detail_csv, all_csv = datatovalues.write_inference_csvs(
            self.dest_dir, ["cat.jpg", "dog.jpg"], class_names, "classify"
        )

        self.assertTrue(os.path.exists(detail_csv))
        self.assertIsNotNone(all_csv)
        self.assertTrue(os.path.exists(all_csv))

        with open(detail_csv, newline="") as f:
            top1_rows = list(csv.DictReader(f))
        self.assertEqual(len(top1_rows), 2)
        self.assertEqual(top1_rows[0]["Image Name"], "cat.jpg")
        self.assertEqual(top1_rows[0]["Class"], "cat")
        self.assertEqual(top1_rows[0]["Confidence"], "0.7500")
        self.assertEqual(top1_rows[1]["Image Name"], "dog.jpg")
        self.assertEqual(top1_rows[1]["Class"], "dog")
        self.assertEqual(top1_rows[1]["Confidence"], "0.8000")

        with open(all_csv, newline="") as f:
            all_rows = list(csv.DictReader(f))
        self.assertEqual(len(all_rows), 10)
        cat_rows = [r for r in all_rows if r["Image Name"] == "cat.jpg"]
        dog_rows = [r for r in all_rows if r["Image Name"] == "dog.jpg"]
        self.assertEqual(len(cat_rows), 5)
        self.assertEqual(len(dog_rows), 5)
        self.assertEqual(dog_rows[0]["Class"], "dog")
        self.assertEqual(dog_rows[0]["Detection #"], "1")

    def test_detect_keeps_all_detections_in_detections_csv_and_skips_all_csv(self):
        self._create_image_and_labels(
            "scene.jpg",
            [
                "0 0.5 0.5 0.2 0.2 0.90",
                "1 0.2 0.2 0.1 0.1 0.65",
            ],
        )

        class_names = ["cat", "dog"]
        _, detail_csv, all_csv = datatovalues.write_inference_csvs(
            self.dest_dir, ["scene.jpg"], class_names, "detect"
        )

        self.assertIsNone(all_csv)
        self.assertFalse(os.path.exists(os.path.join(self.dest_dir, "inference_detections_all.csv")))

        with open(detail_csv, newline="") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 2)


if __name__ == "__main__":
    unittest.main()
