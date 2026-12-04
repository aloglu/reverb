"""Make Anki packages (.apkg/.colpkg) for reverb's import tests, with Anki itself.

Run: scripts/anki-fixtures/make.sh  (writes apps/server/src/services/anki/fixtures/)
Each package comes with <name>.expected.json: what Anki itself says about every
card (rendered question/answer HTML, deck, scheduling, FSRS memory state).
"""
import base64, json, os, shutil, sys, tempfile, time
from google.protobuf.json_format import MessageToDict

from anki.collection import Collection, ExportAnkiPackageOptions
from anki.import_export_pb2 import ExportLimit

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
PNG2 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR42mNk+M9Qz8DAwMAAAA4AAf9kBPMAAAAASUVORK5CYII="
)


def build(fsrs: bool) -> Collection:
    tmp = tempfile.mkdtemp()
    path = os.path.join(tmp, "collection.anki2")
    col = Collection(path)
    # Start the collection 90 days ago, so day numbers are realistic.
    col.db.execute("update col set crt = crt - 90 * 86400")
    col.close()
    col = Collection(path)
    col.set_config("fsrs", fsrs)
    mm, dm, sched = col.models, col.decks, col.sched

    # Media files.
    col.media.write_data("pic one.png", PNG)
    col.media.write_data("pic2.png", PNG2)
    col.media.write_data("pic3.png", PNG)
    col.media.write_data("hola.mp3", b"ID3fake-mp3")

    # Decks: a hierarchy, and a preset with its own options and FSRS parameters.
    lang = dm.id("Languages")
    spanish = dm.id("Languages::Spanish")
    verbs = dm.id("Languages::Spanish::Verbs")
    geology = dm.id("Geology")
    conf = dm.add_config_returning_id("Languages")
    c = dm.get_config(conf)
    c["new"]["perDay"] = 15
    c["rev"]["perDay"] = 150
    c["rev"]["maxIvl"] = 3650
    c["desiredRetention"] = 0.85
    params = [0.3, 1.1, 2.9, 15.0, 7.1, 0.55, 1.6, 0.012, 1.45, 0.14, 0.92, 1.9, 0.11, 0.29, 2.25, 0.23, 2.9, 0.47, 0.06, 0.12, 0.1]
    c["fsrsParams6"] = params
    dm.update_config(c)
    for did in (lang, spanish, verbs):
        d = dm.get(did)
        d["conf"] = conf
        dm.save(d)
    # Per-deck limits (Anki's "This deck" and "Today only").
    d = dm.get(spanish)
    d["reviewLimit"] = 100
    d["newLimitToday"] = {"limit": 5, "today": sched.today}
    dm.save(d)

    def add(model_name, deck, fields, tags=""):
        m = mm.by_name(model_name)
        note = col.new_note(m)
        for k, v in fields.items():
            note[k] = v
        note.tags = tags.split()
        col.add_note(note, deck)
        return note

    add("Basic", spanish, {"Front": "<b>Hola</b>&nbsp;amigo", "Back": "Hello<br>friend [sound:hola.mp3]"}, "spanish vocab::greetings")
    add("Basic (and reversed card)", spanish, {"Front": "perro", "Back": "dog"}, "spanish")
    add("Basic (optional reversed card)", spanish, {"Front": "gato", "Back": "cat", "Add Reverse": ""})
    add("Basic (optional reversed card)", spanish, {"Front": "casa", "Back": "house", "Add Reverse": "y"})
    add("Basic (type in the answer)", geology, {"Front": "Capital of Peru", "Back": "Lima"})
    add("Cloze", geology, {"Text": "{{c1::Ottawa::city}} is the capital of {{c2::Canada}}.", "Back Extra": "Since 1857"}, "geo")
    add("Cloze", geology, {"Text": "Water is {{c1::H}}<sub>2</sub>{{c1::O}}", "Back Extra": ""})
    add("Basic", geology, {"Front": 'Basalt <img src="pic one.png">', "Back": 'Volcanic <img src="pic2.png"><img src="pic3.png">'}, "rocks leech-candidate")
    add("Basic", geology, {"Front": "<ul><li>quartz</li><li>mica</li></ul>", "Back": "5 &lt; 7 &amp; 8 &gt; 6<div>second line</div>"})
    add("Basic", verbs, {"Front": "hablar", "Back": "to speak"})
    add("Basic", dm.id("Default"), {"Front": "Default deck card", "Back": "x"})
    add("Image Occlusion", geology, {"Occlusion": "{{c1::image-occlusion:rect:left=.1:top=.1:width=.3:height=.2:oi=1}}", "Image": '<img src="pic one.png">', "Header": "Label the rock"})

    # A custom note type with a conditional section and a sound field.
    vocab = mm.new("Vocab")
    for name in ("Word", "Meaning", "Example", "Audio"):
        mm.add_field(vocab, mm.new_field(name))
    t = mm.new_template("Recognition")
    t["qfmt"] = "{{Word}}{{#Example}}<br><i>{{Example}}</i>{{/Example}}{{^Example}}<br>(no example){{/Example}}"
    t["afmt"] = "{{FrontSide}}<hr id=answer>{{Meaning}}<br>{{Audio}}"
    mm.add_template(vocab, t)
    mm.add(vocab)
    add("Vocab", spanish, {"Word": "comer", "Meaning": "to eat", "Example": "Yo como pan", "Audio": "[sound:hola.mp3]"})
    add("Vocab", spanish, {"Word": "beber", "Meaning": "to drink", "Example": "", "Audio": ""})

    cards = {}
    for cid in col.find_cards(""):
        card = col.get_card(cid)
        cards.setdefault(card.note()["Front"] if "Front" in card.note() else card.note().fields[0], []).append(card)

    from anki.scheduler.v3 import CardAnswer
    R = {1: CardAnswer.AGAIN, 2: CardAnswer.HARD, 3: CardAnswer.GOOD, 4: CardAnswer.EASY}

    def answer(card, ease):
        card = col.get_card(card.id)
        card.start_timer()
        states = col._backend.get_scheduling_states(card.id)
        sched.answer_card(sched.build_answer(card=card, states=states, rating=R[ease]))

    # Learning, review and relearning cards with real answers.
    answer(cards["perro"][0], 3)            # learning
    answer(cards["perro"][1], 4)            # review (Easy graduates)
    answer(cards["casa"][0], 4)
    answer(cards["casa"][1], 2)
    hablar = cards["hablar"][0]
    answer(hablar, 4)
    sched.set_due_date([hablar.id], "0")
    answer(hablar, 1)                        # relearning, 1 lapse
    # A leech: 8 lapses.
    basalt = cards[next(k for k in cards if k.startswith("Basalt"))][0]
    answer(basalt, 4)
    for _ in range(8):
        sched.set_due_date([basalt.id], "0")
        answer(basalt, 1)
        answer(basalt, 3)
    # Suspended, buried and flagged cards.
    sched.suspend_cards([cards["gato"][0].id])
    sched.bury_cards([cards["Default deck card"][0].id])
    col.set_user_flag_for_cards(1, [cards["casa"][0].id])
    if not fsrs:
        add_histories(col, geology)
    return col


def add_histories(col, deck):
    """SM-2 review cards with histories spread over weeks, as real use makes them.

    Each history is a list of (days_ago, ease, revlog_type, ivl, last_ivl); a negative
    ivl is a learning step in seconds. The card ends as a review card.
    """
    today = col.sched.today
    now = int(time.time())
    plans = {
        "History with learning steps": ([(60, 3, 0, -600, 0), (60, 3, 0, 1, -600), (59, 3, 1, 3, 1), (56, 3, 1, 8, 3), (48, 3, 1, 20, 8), (28, 2, 1, 24, 20)], 24, 2350, 0, 4),
        "History with a lapse": ([(40, 3, 0, -600, 0), (40, 3, 0, 1, -600), (39, 3, 1, 3, 1), (36, 1, 1, -600, 3), (36, 3, 2, 1, -600), (35, 3, 1, 2, 1), (33, 4, 1, 6, 2)], 6, 2150, 1, 27),
        "History without learning steps": ([(30, 3, 1, 15, 7), (15, 3, 1, 35, 15)], 35, 2500, 0, -20),
        "No history": ([], 50, 2700, 0, 10),
    }
    for front, (hist, ivl, factor, lapses, overdue) in plans.items():
        note = col.new_note(col.models.by_name("Basic"))
        note["Front"], note["Back"] = front, "answer"
        col.add_note(note, deck)
        card = note.cards()[0]
        for i, (ago, ease, rtype, rivl, last) in enumerate(hist):
            rid = (now - ago * 86400) * 1000 + i * 60_000
            col.db.execute("insert into revlog values (?,?,?,?,?,?,?,?,?)", rid, card.id, -1, ease, rivl, last, factor, 8000, rtype)
        card.type = card.queue = 2
        card.ivl, card.factor, card.lapses = ivl, factor, lapses
        card.reps = len(hist) or 5
        card.due = today - overdue
        col.update_card(card)


def expected(col: Collection) -> dict:
    out = {"crt": col.crt, "revlog_rows": col.db.all("select id, cid, ease, ivl, lastIvl, factor, time, type from revlog order by id"), "today": col.sched.today, "cards": [], "decks": [], "configs": [], "revlog": col.db.scalar("select count() from revlog")}
    out["now"] = int(time.time() * 1000)
    fsrs_on = col.get_config("fsrs", False)
    for cid in sorted(col.find_cards("")):
        card = col.get_card(cid)
        note = card.note()
        ms = card.memory_state
        extra = {}
        if fsrs_on and card.queue >= 0:
            states = MessageToDict(col._backend.get_scheduling_states(cid), preserving_proto_field_name=True)
            extra["next_states"] = {k: states[k] for k in ("again", "hard", "good", "easy") if k in states}

        out["cards"].append({
            "id": card.id, "nid": note.id, "guid": note.guid, "ord": card.ord,
            "deck": col.decks.name(card.did), "notetype": note.note_type()["name"],
            "tags": note.tags, "fields": dict(note.items()),
            "question": card.question(), "answer": card.answer(),
            "type": card.type, "queue": card.queue, "due": card.due, "ivl": card.ivl,
            "factor": card.factor, "reps": card.reps, "lapses": card.lapses, "flags": card.flags,
            "stability": ms.stability if ms else None, "difficulty": ms.difficulty if ms else None,
            "last_review_time": card.last_review_time if hasattr(card, "last_review_time") else None,
            **extra,
        })
    for d in col.decks.all_names_and_ids():
        deck = col.decks.get(d.id)
        out["decks"].append({"id": d.id, "name": d.name, "conf": deck.get("conf"), "reviewLimit": deck.get("reviewLimit"), "newLimit": deck.get("newLimit"), "newLimitToday": deck.get("newLimitToday"), "reviewLimitToday": deck.get("reviewLimitToday")})
    for c in col.decks.all_config():
        out["configs"].append({"id": c["id"], "name": c["name"], "newPerDay": c["new"]["perDay"], "revPerDay": c["rev"]["perDay"], "maxIvl": c["rev"]["maxIvl"], "desiredRetention": c.get("desiredRetention"), "fsrsParams6": c.get("fsrsParams6"), "fsrsParams5": c.get("fsrsParams5")})
    return out


def export(col, name, **opts):
    path = os.path.join(OUT, name)
    col.export_anki_package(out_path=path, options=ExportAnkiPackageOptions(**opts), limit=ExportLimit(whole_collection={}))
    print("wrote", name, os.path.getsize(path), "bytes")


col = build(fsrs=True)
exp = expected(col)
full = dict(with_scheduling=True, with_deck_configs=True, with_media=True)
export(col, "fsrs-modern.apkg", legacy=False, **full)
export(col, "fsrs-legacy.apkg", legacy=True, **full)
export(col, "no-scheduling.apkg", legacy=False, with_scheduling=False, with_deck_configs=False, with_media=True)
col.export_collection_package(os.path.join(OUT, "fsrs-modern.colpkg"), include_media=True, legacy=False)
print("wrote fsrs-modern.colpkg")
json.dump(exp, open(os.path.join(OUT, "fsrs.expected.json"), "w"), indent=1, ensure_ascii=False)
col.close()

col = build(fsrs=False)
exp = expected(col)
export(col, "sm2-legacy.apkg", legacy=True, **full)

# Turn FSRS on as the Deck Options screen does (no rescheduling), and keep the
# memory state that Anki computes for each card: the import must match it.
from anki import deck_config_pb2 as dc
cur = col.decks.get_deck_configs_for_update(1)
col.decks.update_deck_configs(dc.UpdateDeckConfigsRequest(
    target_deck_id=1, configs=[c.config for c in cur.all_config], mode=0,
    card_state_customizer=cur.card_state_customizer, limits=cur.current_deck.limits,
    new_cards_ignore_review_limit=cur.new_cards_ignore_review_limit, fsrs=True,
    apply_all_parent_limits=cur.apply_all_parent_limits, fsrs_reschedule=False))
for c in exp["cards"]:
    ms = col.get_card(c["id"]).memory_state
    c["fsrs_on"] = {"stability": ms.stability, "difficulty": ms.difficulty} if ms else None
    if c["queue"] >= 0 and c["type"] != 0:
        states = MessageToDict(col._backend.get_scheduling_states(c["id"]), preserving_proto_field_name=True)
        c["fsrs_on_next_states"] = {k: states[k] for k in ("again", "hard", "good", "easy")}
exp["fsrs_on_now"] = int(time.time() * 1000)
json.dump(exp, open(os.path.join(OUT, "sm2.expected.json"), "w"), indent=1, ensure_ascii=False)
col.close()
