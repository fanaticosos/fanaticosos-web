#!/usr/bin/env python3

import copy
import json
import os
import re
import tempfile
import unittest
from pathlib import Path

from translate_article_qwen import (
    build_correction_prompt,
    build_prompt,
    create_batches,
    glossary_term_occurs,
    split_batch,
    translate_request,
    validate_segment_translation,
    write_failure_artifact,
)


class TranslateArticleQwenTests(unittest.TestCase):
    def setUp(self):
        self.request = {
            "schemaVersion": 1,
            "articleId": "00000000-0000-4000-8000-000000000001",
            "sourceLocale": "es",
            "targetLocale": "en",
            "segments": [
                {
                    "id": "title",
                    "kind": "title",
                    "text": "Los Bears ganan 27-24 en Chicago",
                    "preserve": ["Bears", "Chicago"],
                },
                {
                    "id": "body-001",
                    "kind": "paragraph",
                    "text": "Caleb Williams lanzó dos pases de anotación.",
                },
            ],
        }
        self.glossary = {
            "version": 3,
            "protectedNames": ["Bears", "Chicago", "Caleb Williams"],
            "terms": [
                {"source": "pase de anotación", "target": "touchdown pass"}
            ],
        }

    def test_batches_preserve_order(self):
        batches = create_batches(self.request["segments"], 60)
        self.assertEqual([[item["id"] for item in batch] for batch in batches], [["title"], ["body-001"]])

    def test_real_article_sized_input_uses_one_model_load(self):
        lengths = [157] * 119
        lengths[-1] += 38
        segments = [
            {"id": f"segment-{index:03d}", "kind": "paragraph", "text": "x" * length}
            for index, length in enumerate(lengths)
        ]
        self.assertEqual(sum(lengths), 18_721)
        batches = create_batches(segments, 20_000)
        self.assertEqual(len(batches), 1)
        self.assertTrue(
            all(
                sum(len(item["text"]) for item in batch) <= 20_000
                for batch in batches
            )
        )
        self.assertEqual(
            [item["id"] for batch in batches for item in batch],
            [item["id"] for item in segments],
        )

    def test_rejects_oversized_single_segment(self):
        with self.assertRaisesRegex(ValueError, "segment exceeds model batch limit"):
            create_batches(self.request["segments"], 10)

    def test_split_batch_balances_characters_without_changing_order(self):
        segments = [
            {"id": "one", "text": "x" * 10},
            {"id": "two", "text": "x" * 40},
            {"id": "three", "text": "x" * 20},
            {"id": "four", "text": "x" * 10},
        ]
        left, right = split_batch(segments)
        self.assertEqual([segment["id"] for segment in left], ["one", "two"])
        self.assertEqual([segment["id"] for segment in right], ["three", "four"])

    def test_malformed_batch_is_split_and_retried_automatically(self):
        responses = iter(
            [
                '[{"id":"title","translation":"The Bears win 27-24 in Chicago"}',
                '[{"id":"title","translation":"The Bears win 27-24 in Chicago"}]',
                '[{"id":"body-001","translation":"Caleb Williams threw two touchdown passes."}]',
            ]
        )
        prompts = []

        def invoke(prompt: str) -> str:
            prompts.append(prompt)
            return next(responses)

        result = translate_request(
            self.request,
            self.glossary,
            invoke,
            model_revision="model-revision",
            runtime_version="runtime-version",
            configuration_version="10",
            max_batch_characters=700,
        )

        self.assertEqual(len(prompts), 3)
        self.assertEqual(
            [segment["id"] for segment in result["segments"]],
            ["title", "body-001"],
        )

    def test_malformed_single_segment_still_fails(self):
        request = copy.deepcopy(self.request)
        request["segments"] = [request["segments"][0]]
        with self.assertRaisesRegex(
            ValueError, "model output does not contain a translations JSON object"
        ):
            translate_request(
                request,
                self.glossary,
                lambda _: "not json",
                model_revision="model-revision",
                runtime_version="runtime-version",
                configuration_version="10",
                max_batch_characters=700,
            )

    def test_prompt_contains_contract_and_no_think(self):
        prompt = build_prompt(self.request["segments"], self.glossary)
        self.assertIn("pase de anotación = touchdown pass", prompt)
        self.assertIn('"id":"title"', prompt)
        self.assertIn("/no_think", prompt)
        self.assertNotIn('"id":"segment-id"', prompt)
        self.assertIn("Every `translation` value must be English", prompt)
        self.assertIn(
            '"id":"example-only","translation":"The defense forced a fumble in the red zone."',
            prompt,
        )
        self.assertEqual(prompt.count('"id":"title"'), 1)

    def test_prompt_demonstration_is_separate_from_article_payload(self):
        prompt = build_prompt(self.request["segments"], self.glossary)
        self.assertEqual(prompt.count('"id":"example-only"'), 2)
        self.assertLess(
            prompt.index('"id":"example-only","translation"'),
            prompt.index('"id":"title"'),
        )

    def test_correction_prompt_identifies_rejected_output_and_error(self):
        prompt = build_correction_prompt(
            self.request["segments"][0],
            self.glossary,
            "Los Bears ganan 27-24 en Chicago",
            "title: translation appears to remain Spanish",
        )
        self.assertIn("The previous translation was rejected", prompt)
        self.assertIn("Rejected translation:", prompt)
        self.assertIn("translation appears to remain Spanish", prompt)
        self.assertIn("must appear verbatim", prompt)

    def test_prompt_includes_only_batch_relevant_glossary_terms(self):
        glossary = copy.deepcopy(self.glossary)
        glossary["terms"].append(
            {"source": "zona roja", "target": "red zone"}
        )
        prompt = build_prompt([self.request["segments"][1]], glossary)
        self.assertIn("pase de anotación = touchdown pass", prompt)
        self.assertNotIn("zona roja = red zone", prompt)

    def test_glossary_relevance_handles_plural_and_accents(self):
        self.assertTrue(
            glossary_term_occurs(
                "formación nickel",
                "Chicago alternó formaciones nickel en defensa.",
            )
        )
        self.assertFalse(
            glossary_term_occurs(
                "zona roja",
                "Chicago alternó formaciones nickel en defensa.",
            )
        )

    def test_numbered_coverage_terms_do_not_match_generic_coverage(self):
        source = (
            "Cobertura secundaria inconsistente que dejó escapar jugadas largas."
        )
        self.assertFalse(glossary_term_occurs("cobertura 0", source))
        self.assertFalse(glossary_term_occurs("cobertura 4", source))
        self.assertTrue(
            glossary_term_occurs(
                "cobertura 2",
                "Chicago utilizó cobertura 2 durante el último cuarto.",
            )
        )

    def test_glossary_validation_accepts_natural_inflection(self):
        segment = {
            "id": "turnover",
            "kind": "paragraph",
            "text": "Los Bears perdieron un balón suelto.",
            "preserve": ["Bears"],
        }
        glossary = {
            "version": 4,
            "protectedNames": ["Bears"],
            "terms": [{"source": "balón suelto", "target": "fumble"}],
        }
        validate_segment_translation(
            segment,
            "The Bears lost possession after fumbling.",
            glossary,
        )

    def test_production_glossary_translates_entregas_as_turnovers(self):
        glossary_path = Path(__file__).parents[2] / "config" / "translation" / "glossary.json"
        glossary = json.loads(glossary_path.read_text(encoding="utf-8"))
        segment = {
            "id": "turnovers",
            "kind": "paragraph",
            "text": "Green Bay convirtió cinco entregas de balón en puntos.",
            "preserve": ["Green Bay"],
        }

        validate_segment_translation(
            segment,
            "Green Bay converted five turnovers into points.",
            glossary,
        )
        with self.assertRaisesRegex(ValueError, "entrega de balón -> turnover"):
            validate_segment_translation(
                segment,
                "Green Bay converted five handoffs into points.",
                glossary,
            )

    def test_glossary_validation_requires_punt_not_kick(self):
        segment = {
            "id": "weather",
            "kind": "paragraph",
            "text": "El viento complicó los despejes.",
            "preserve": [],
        }
        glossary = {
            "version": 4,
            "protectedNames": [],
            "terms": [{
                "source": "despeje",
                "target": "punt",
                "enforceExactTarget": True,
            }],
        }
        with self.assertRaisesRegex(ValueError, "despeje -> punt"):
            validate_segment_translation(
                segment,
                "The wind complicated the kicks.",
                glossary,
            )

    def test_editorial_phrase_requires_drive(self):
        segment = {
            "id": "analysis",
            "kind": "paragraph",
            "text": "Los Bears abrieron con una serie ofensiva de 12 jugadas.",
            "preserve": ["Bears", "12"],
        }
        glossary = {
            "version": 5,
            "protectedNames": ["Bears"],
            "terms": [{
                "source": "serie ofensiva",
                "target": "drive",
                "enforceExactTarget": True,
            }],
        }
        with self.assertRaisesRegex(ValueError, "serie ofensiva -> drive"):
            validate_segment_translation(
                segment,
                "The Bears opened with a 12-play offensive series.",
                glossary,
            )
        validate_segment_translation(
            segment,
            "The Bears opened with a 12-play drive.",
            glossary,
        )

    def test_editorial_phrase_requires_natural_punting_construction(self):
        segment = {
            "id": "weather",
            "kind": "paragraph",
            "text": "El viento complicó los despejes.",
            "preserve": [],
        }
        glossary = {
            "version": 5,
            "protectedNames": [],
            "terms": [
                {
                    "source": "complicó los despejes",
                    "target": "made punting difficult",
                    "enforceExactTarget": True,
                }
            ],
        }
        with self.assertRaisesRegex(
            ValueError, "complicó los despejes -> made punting difficult"
        ):
            validate_segment_translation(
                segment,
                "The wind complicated the punts.",
                glossary,
            )
        validate_segment_translation(
            segment,
            "The wind made punting difficult.",
            glossary,
        )

    def test_translates_batches_and_builds_provenance(self):
        responses = iter(
            [
                {
                    "translations": [
                        {
                            "id": "title",
                            "translation": "The Bears win 27-24 in Chicago",
                        }
                    ]
                },
                {
                    "translations": [
                        {
                            "id": "body-001",
                            "translation": "Caleb Williams threw two touchdown passes.",
                        }
                    ]
                },
            ]
        )

        result = translate_request(
            self.request,
            self.glossary,
            lambda _: json.dumps(next(responses)),
            model_revision="model-revision",
            runtime_version="runtime-version",
            configuration_version="1",
            max_batch_characters=60,
        )

        self.assertEqual(result["engine"], "llama.cpp")
        self.assertEqual(result["glossaryVersion"], 3)
        self.assertEqual([item["id"] for item in result["segments"]], ["title", "body-001"])
        self.assertEqual(len(result["sourceRevision"]), 64)

    def test_retries_one_invalid_segment_with_focused_correction(self):
        request = copy.deepcopy(self.request)
        request["segments"] = [
            {
                "id": "turnover",
                "kind": "paragraph",
                "text": "Los Bears perdieron un balón suelto en la zona roja.",
                "preserve": ["Bears"],
            }
        ]
        glossary = {
            "version": 4,
            "protectedNames": ["Bears"],
            "terms": [
                {
                    "source": "balón suelto",
                    "target": "fumble",
                    "enforceExactTarget": True,
                },
                {"source": "zona roja", "target": "red zone"},
            ],
        }
        responses = iter(
            [
                '[{"id":"turnover","translation":"The Bears turned the ball over in the red zone."}]',
                '[{"id":"turnover","translation":"The Bears lost a fumble in the red zone."}]',
            ]
        )
        prompts = []

        def invoke(prompt: str) -> str:
            prompts.append(prompt)
            return next(responses)

        result = translate_request(
            request,
            glossary,
            invoke,
            model_revision="model-revision",
            runtime_version="runtime-version",
            configuration_version="6",
            max_batch_characters=700,
        )

        self.assertEqual(len(prompts), 2)
        self.assertIn("balón suelto -> fumble", prompts[1])
        self.assertEqual(
            result["segments"][0]["translation"],
            "The Bears lost a fumble in the red zone.",
        )

    def test_rejects_missing_protected_name_or_score(self):
        segment = self.request["segments"][0]
        with self.assertRaisesRegex(ValueError, "missing protected values"):
            validate_segment_translation(segment, "They win in the city", self.glossary)

    def test_accepts_equivalent_billion_conversion(self):
        segment = {
            "id": "body-005",
            "kind": "paragraph",
            "text": "Indiana podría destinar más de 1,000 millones de dólares.",
            "preserve": [],
        }
        glossary = {"version": 1, "protectedNames": [], "terms": []}
        validate_segment_translation(
            segment,
            "Indiana could allocate more than $1 billion.",
            glossary,
        )

    def test_accepts_central_time_for_hora_de_chicago(self):
        segment = {
            "id": "body-046",
            "kind": "paragraph",
            "text": "El partido será a las 6:00 p. m., hora de Chicago.",
            "preserve": [],
        }
        glossary = {"version": 1, "protectedNames": ["Chicago"], "terms": []}
        validate_segment_translation(
            segment,
            "The game will be at 6:00 p.m. Central Time.",
            glossary,
        )

    def test_accepts_central_time_for_clock_de_chicago(self):
        segment = {
            "id": "body-001",
            "kind": "paragraph",
            "text": "El partido será a las **12:00 p. m. de Chicago**.",
            "preserve": [],
        }
        glossary = {"version": 1, "protectedNames": ["Chicago"], "terms": []}
        validate_segment_translation(
            segment,
            "The game will be at **12:00 p.m. Central Time**.",
            glossary,
        )

    def test_rejects_wrong_billion_conversion(self):
        segment = {
            "id": "body-005",
            "kind": "paragraph",
            "text": "Indiana podría destinar más de 1,000 millones de dólares.",
            "preserve": [],
        }
        glossary = {"version": 1, "protectedNames": [], "terms": []}
        with self.assertRaisesRegex(ValueError, "missing protected values: 1,000"):
            validate_segment_translation(
                segment,
                "Indiana could allocate more than $2 billion.",
                glossary,
            )

    def test_rejects_missing_glossary_translation(self):
        segment = copy.deepcopy(self.request["segments"][1])
        segment["text"] = "Caleb Williams lanzó un pase de anotación."
        glossary = copy.deepcopy(self.glossary)
        glossary["terms"][0]["enforceExactTarget"] = True
        with self.assertRaisesRegex(ValueError, "glossary validation failed"):
            validate_segment_translation(
                segment,
                "Caleb Williams threw two scoring throws.",
                glossary,
            )

    def test_accepts_contextual_glossary_wording_without_literal_target(self):
        segment = {
            "id": "body-025",
            "kind": "paragraph",
            "text": "El corredor de Atlanta llegaba como líder terrestre de la liga.",
            "preserve": [],
        }
        glossary = {
            "version": 1,
            "protectedNames": [],
            "terms": [{
                "source": "corredor",
                "target": "running back",
            }],
        }
        validate_segment_translation(
            segment,
            "The Atlanta rusher came into the game as the league's leading rusher.",
            glossary,
        )

    def test_accepts_back_for_corredor_in_body_027(self):
        segment = {
            "id": "body-027",
            "kind": "list-item",
            "text": (
                "**D'Andre Swift llegó a siete touchdowns terrestres en los "
                "primeros siete partidos.** Ningún corredor de Chicago alcanzaba "
                "esa cifra tan pronto en una temporada desde Neal Anderson en 1990."
            ),
            "preserve": [],
        }
        glossary = {
            "version": 1,
            "protectedNames": ["Chicago"],
            "terms": [{
                "source": "corredor",
                "target": "running back",
            }],
        }
        validate_segment_translation(
            segment,
            (
                "**D'Andre Swift reached seven rushing touchdowns in the first "
                "seven games.** No Chicago back had reached that number so early "
                "in a season since Neal Anderson in 1990."
            ),
            glossary,
        )

    def test_accepts_yards_per_reception_for_body_009(self):
        segment = {
            "id": "body-009",
            "kind": "paragraph",
            "text": (
                "**Cuatro atrapadas. 130 yardas. Un touchdown. Todas antes del "
                "descanso.** Ese fue el daño de Luther Burden III, cuyo promedio "
                "de **32.5 yardas por recepción** resume una noche de explosividad "
                "poco común."
            ),
            "preserve": [],
        }
        glossary = {
            "version": 1,
            "protectedNames": [],
            "terms": [{
                "source": "yardas por recepción",
                "target": "receiving yards",
            }],
        }
        validate_segment_translation(
            segment,
            (
                "**Four catches. 130 yards. A touchdown. All before halftime.** "
                "That was the damage of Luther Burden III, whose **32.5 yards per "
                "reception average** summarizes a night of rare explosiveness."
            ),
            glossary,
        )

    def test_accepts_offensive_linemen_for_body_010(self):
        segment = {
            "id": "body-010",
            "kind": "paragraph",
            "text": (
                "En el touchdown de 24 yardas, un pase pantalla se transformó en "
                "una carrera entre bloqueadores: Colston Loveland, Kalif Raymond "
                "y hasta jugadores de la línea ofensiva acompañaron la jugada."
            ),
            "preserve": [],
        }
        glossary = {
            "version": 1,
            "protectedNames": [],
            "terms": [{
                "source": "línea ofensiva",
                "target": "offensive line",
            }],
        }
        validate_segment_translation(
            segment,
            (
                "On the 24-yard touchdown, a screen pass turned into a run between "
                "blockers: Colston Loveland, Kalif Raymond, and even offensive "
                "linemen accompanied the play."
            ),
            glossary,
        )

    def test_rejects_output_that_remains_spanish(self):
        segment = self.request["segments"][0]
        with self.assertRaisesRegex(ValueError, "appears to remain Spanish"):
            validate_segment_translation(
                segment,
                "Los Bears ganan 27-24 en Chicago",
                self.glossary,
            )

    def test_accepts_repeated_english_article_in_heading(self):
        segment = {
            "id": "body-021",
            "kind": "heading",
            "text": "IV. Una práctica sin libreto y el bombazo Williams-Odunze",
            "preserve": [],
        }
        glossary = {"version": 1, "protectedNames": [], "terms": []}
        validate_segment_translation(
            segment,
            "IV. A practice without a script and the Williams-Odunze bomb",
            glossary,
        )

    def test_failure_does_not_return_partial_result(self):
        invalid = copy.deepcopy(self.request)
        invalid["segments"][1]["text"] = (
            "Los Bears ganaron 20-17 después de una gran remontada."
        )
        calls = 0

        def invoke(_: str) -> str:
            nonlocal calls
            calls += 1
            if calls == 1:
                return json.dumps(
                    {
                        "translations": [
                            {
                                "id": "title",
                                "translation": "The Bears win 27-24 in Chicago",
                            }
                        ]
                    }
                )
            return json.dumps(
                {
                    "translations": [
                        {"id": "body-001", "translation": "They won."}
                    ]
                }
            )

        with self.assertRaisesRegex(ValueError, "missing protected values"):
            translate_request(
                invalid,
                self.glossary,
                invoke,
                model_revision="model-revision",
                runtime_version="runtime-version",
                configuration_version="1",
                max_batch_characters=60,
            )

    def test_failure_artifact_is_private_and_bounded(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "failed-output.json"
            write_failure_artifact(path, ValueError("invalid response"), "x" * 1_000_010)
            with path.open(encoding="utf-8") as handle:
                artifact = json.load(handle)
            self.assertEqual(artifact["errorType"], "ValueError")
            self.assertEqual(artifact["error"], "invalid response")
            self.assertEqual(len(artifact["lastRawOutput"]), 1_000_000)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_runaway_corrections_stop_at_the_call_budget(self):
        """A segment that never validates must fail fast, not burn the ceiling.

        Before this bound, every rejected segment bought another full
        generation, and a long article spiralled until systemd killed it.
        """
        calls = []
        request = copy.deepcopy(self.request)
        request["segments"] = [
            {"id": f"body-{index:03d}", "kind": "paragraph",
             "text": f"El equipo anotó en la jugada número {index}."}
            for index in range(1, 9)
        ]

        def invoke(prompt: str) -> str:
            # Unparseable output makes translate_batch split the batch and
            # regenerate both halves, which is the spiral that burned the
            # runtime ceiling on 2026-12-15.
            calls.append(prompt)
            return "not json"

        with self.assertRaises(ValueError) as caught:
            translate_request(
                request,
                self.glossary,
                invoke,
                model_revision="model-revision",
                runtime_version="runtime-version",
                configuration_version="1",
                max_batch_characters=10_000,
                max_model_calls=2,
            )
        self.assertIn("budget", str(caught.exception))
        self.assertEqual(len(calls), 2, "the budget must cap total model calls")


if __name__ == "__main__":
    unittest.main()
