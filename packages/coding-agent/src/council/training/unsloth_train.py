"""Style-only LoRA SFT for a council persona (spec §7). Runs inside the Unsloth container on GB10 (sm_121).

Inputs (mounted at /work): config.json, train.jsonl (chat "messages" rows: system, user = neutral paraphrase,
assistant = verbatim exemplar). Output: /work/adapter (PEFT adapter + tokenizer), /work/metrics.json.
Loss is computed on the assistant turn only, so the adapter learns phrasing, not the neutral content.
"""

import inspect
import json
import time

from unsloth import FastLanguageModel  # must be imported before trl/transformers

from datasets import load_dataset
from trl import SFTConfig, SFTTrainer

cfg = json.load(open("/work/config.json"))
started = time.time()

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name=cfg["base_model"],
    max_seq_length=cfg["max_seq_length"],
    load_in_4bit=cfg["load_in_4bit"],
    dtype=None,
)
model = FastLanguageModel.get_peft_model(
    model,
    r=cfg["lora_r"],
    lora_alpha=cfg["lora_alpha"],
    lora_dropout=0,
    target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    bias="none",
    use_gradient_checkpointing="unsloth",
    random_state=cfg["seed"],
)

dataset = load_dataset("json", data_files="/work/train.jsonl", split="train")


def to_text(row):
    prompt = tokenizer.apply_chat_template(row["messages"][:-1], tokenize=False, add_generation_prompt=True)
    full = tokenizer.apply_chat_template(row["messages"], tokenize=False)
    return {"prompt": prompt, "completion": full[len(prompt):]}


dataset = dataset.map(to_text, remove_columns=dataset.column_names)

config_params = inspect.signature(SFTConfig.__init__).parameters
config_kwargs = dict(
    per_device_train_batch_size=cfg["batch_size"],
    gradient_accumulation_steps=cfg["grad_accum"],
    warmup_steps=5,
    num_train_epochs=cfg["epochs"],
    learning_rate=cfg["learning_rate"],
    logging_steps=5,
    optim="adamw_8bit",
    weight_decay=0.01,
    lr_scheduler_type="linear",
    seed=cfg["seed"],
    output_dir="/work/out",
    report_to="none",
)
# prompt/completion datasets: TRL trains on the completion only (completion_only_loss).
if "completion_only_loss" in config_params:
    config_kwargs["completion_only_loss"] = True
for name in ("max_length", "max_seq_length"):
    if name in config_params:
        config_kwargs[name] = cfg["max_seq_length"]
        break

trainer_params = inspect.signature(SFTTrainer.__init__).parameters
trainer_kwargs = dict(model=model, train_dataset=dataset, args=SFTConfig(**config_kwargs))
trainer_kwargs["processing_class" if "processing_class" in trainer_params else "tokenizer"] = tokenizer

stats = SFTTrainer(**trainer_kwargs).train()
model.save_pretrained("/work/adapter")
tokenizer.save_pretrained("/work/adapter")
json.dump(
    {
        "train_loss": float(stats.training_loss),
        "steps": int(stats.global_step),
        "seconds": time.time() - started,
        "rows": len(dataset),
    },
    open("/work/metrics.json", "w"),
)
