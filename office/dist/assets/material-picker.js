"use strict";

const TimekeeperPicker = (() => {
  const rows = window.TimekeeperMaterials.targets;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.material)) groups.set(row.material, []);
    groups.get(row.material).push(row);
  }
  const initial = rows.find((row) => row.material === "翡翠石板" && row.stage === "13-20E") || rows[0];

  function mount(container, selectedId, onChange, accept = () => true) {
    const material = container.querySelector("[data-material]");
    const stages = container.querySelector("[data-material-stage]");
    const allowed = rows.filter(accept);
    if (!allowed.length) {
      material.replaceChildren(new Option("暂无可用材料", ""));
      stages.replaceChildren(new Option("暂无可用关卡", ""));
      return;
    }
    material.replaceChildren(...Array.from(new Set(allowed.map(row => row.material)), name => new Option(name, name)));
    const selected = allowed.find(row => row.id === selectedId) || allowed[0];
    material.value = selected.material;
    function populate(preferred) {
      const options = (groups.get(material.value) || []).filter(accept);
      stages.replaceChildren(...options.map((row) => new Option(row.label, row.id)));
      if (preferred) stages.value = preferred;
    }
    populate(selected.id);
    material.addEventListener("change", () => {
      populate();
      onChange(byId.get(stages.value));
    });
    stages.addEventListener("change", () => onChange(byId.get(stages.value)));
  }

  return { mount, initial, get: (id) => byId.get(id) };
})();
