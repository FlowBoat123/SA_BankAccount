"""Plot median successful throughput and p95 by scenario and profile."""
import json
import sys
from pathlib import Path
from statistics import median

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

directory = Path(sys.argv[1])
result = json.loads((directory / "raw.json").read_text(encoding="utf-8"))
scenarios = ["hot", "spread"]
clients = result["concurrency"]
rows = result["measurements"]
fig, axes = plt.subplots(2, len(scenarios), figsize=(10, 6), layout="constrained")

for column, scenario in enumerate(scenarios):
    axes[0, column].set_title("One shared pair" if scenario == "hot" else "Up to ten independent pairs")
    for row_index, metric, axis_label in [
        (0, "successfulPerSecond", "HTTP 201 responses/s"),
        (1, "successfulP95Ms", "HTTP 201 p95 (ms)"),
    ]:
        axis = axes[row_index, column]
        for profile in result["profiles"]:
            values = [
                [row[metric] for row in rows if row["scenario"] == scenario and row["clients"] == n
                 and row["profile"] == profile["name"] and row[metric] is not None]
                for n in clients
            ]
            axis.plot(clients, [median(group) if group else float("nan") for group in values],
                      marker="o", label=profile["name"])
        axis.set(xlabel="Concurrent clients", ylabel=axis_label, xticks=clients)
        axis.grid(axis="y", alpha=0.25)

axes[0, 0].legend()
fig.suptitle("Transfer benchmark · " + result["commit"][:7])
fig.savefig(directory / "transfers.png", dpi=160)
