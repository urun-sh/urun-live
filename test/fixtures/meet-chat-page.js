// The fixture page's side for test/meet-chat.test.ts, added to a Vexa Meet chat fixture: `post` adds a
// line to the message list as Meet renders one, and a click on Send posts the field's text under the
// local participant's label `window.selfLabel`, as Meet does.
let seq = 0;
window.post = (sender, text) => {
	const group = document.createElement("div");
	group.className = "Ss4fHf";
	group.innerHTML = `<div class="HNucUd"><div class="poVWob"></div><div class="MuzmKe">10:43</div></div><div class="beTDc"><div class="RLrADb" data-message-id="m${seq++}"><div jsname="dTKtvb"><div></div></div></div></div>`;
	group.querySelector(".poVWob").textContent = sender;
	group.querySelector('[jsname="dTKtvb"] > div').textContent = text;
	document.querySelector('[data-fixture-id="list"]').append(group);
};
window.chatLines = () => Array.from(document.querySelectorAll('[data-fixture-id="list"] [jsname="dTKtvb"] > div'), line => line.textContent);
document.addEventListener("click", event => {
	if (!event.target.closest('[data-fixture-id="send"]')) return;
	const field = document.querySelector('[data-fixture-id="composer"]');
	if (field.value) window.post(window.selfLabel, field.value);
	field.value = "";
});
