function render(state) {
  document.getElementById("ver").textContent = state.version ? `v${state.version}` : "";
  const st = document.getElementById("status");
  if (state.connected) {
    st.textContent = "已连接";
    st.className = "badge on";
  } else {
    st.textContent = "未连接";
    st.className = "badge off";
  }
  document.getElementById("tabs").textContent = String((state.flowTabs || []).length);
  document.getElementById("tasks").textContent = String(state.activeTaskCount || 0);
  document.getElementById("port").value = String(state.port || 18924);
  document.getElementById("logs").textContent = (state.logs || []).join("\n") || "暂无日志";
}

function refresh() {
  chrome.runtime.sendMessage({ type: "popup_get_state" }, (resp) => {
    if (resp) render(resp);
  });
}

document.getElementById("reconnect").addEventListener("click", () => {
  const port = Number(document.getElementById("port").value) || 18924;
  chrome.runtime.sendMessage({ type: "popup_reconnect", port }, () => setTimeout(refresh, 400));
});

document.getElementById("probe").addEventListener("click", () => {
  document.getElementById("logs").textContent = "正在诊断 Flow DOM...";
  chrome.runtime.sendMessage({ type: "popup_probe" }, (resp) => {
    document.getElementById("logs").textContent = JSON.stringify(resp, null, 2);
  });
});

refresh();
