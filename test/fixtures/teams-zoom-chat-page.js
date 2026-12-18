// The fixture page for test/meet-chat.test.ts's Teams and Zoom cases (`window.platform`): the chat
// panel as Vexa's teams-capture and zoom-capture tests shape it, mounted with one earlier line when
// the chat button opens it, as the services render it only while open. The field posts its text under
// `window.selfLabel` on Enter (Teams) or Send (Zoom); Teams shows the local participant's lines
// without an author. `window.dropPosts` makes the field swallow what is typed.
const zoomUi = window.platform === "zoom";
let seq = 0;
let list;

const button = document.createElement("button");
button.textContent = "Chat";
if (zoomUi) {
	button.setAttribute("aria-label", "open the chat panel");
} else {
	button.id = "chat-button";
	button.setAttribute("aria-label", "Chat");
	button.setAttribute("aria-pressed", "false");
}
document.body.append(button);

window.post = (sender, text) => {
	const line = document.createElement("div");
	if (zoomUi) {
		line.id = `chat-message-${seq++}`;
		line.innerHTML = '<div class="chat-message-text"></div>';
		line.firstChild.textContent = text;
		const group = document.createElement("div");
		group.innerHTML = '<div class="chat-message-text__user-name"></div>';
		group.firstChild.textContent = sender;
		group.append(line);
		list.append(group);
	} else {
		line.dataset.tid = "chat-pane-message";
		line.innerHTML = '<div data-tid="messageBodyContent"></div>';
		line.firstChild.textContent = text;
		if (sender !== window.selfLabel) {
			const author = document.createElement("div");
			author.dataset.tid = "message-author-name";
			author.textContent = sender;
			line.prepend(author);
		}
		list.append(line);
	}
};
window.chatLines = () => Array.from(document.querySelectorAll(zoomUi ? ".chat-message-text" : '[data-tid="messageBodyContent"]'), line => line.textContent);

button.addEventListener("click", () => {
	if (list) return;
	const panel = document.createElement("div");
	list = document.createElement("div");
	if (zoomUi) list.setAttribute("aria-label", "Chat Message List");
	else list.dataset.tid = "chat-pane-list";
	panel.append(list);
	const field = document.createElement("div");
	field.contentEditable = "true";
	field.style.minHeight = "20px";
	const take = () => {
		const text = field.textContent;
		field.textContent = "";
		if (text && !window.dropPosts) window.post(window.selfLabel, text);
	};
	if (zoomUi) {
		const outer = document.createElement("div");
		outer.className = "chat-rtf-box__editor-outer";
		field.className = "tiptap ProseMirror";
		outer.append(field);
		const send = document.createElement("button");
		send.className = "chat-rtf-box__send";
		send.setAttribute("aria-label", "send");
		send.textContent = "Send";
		send.addEventListener("click", take);
		panel.append(outer, send);
		button.setAttribute("aria-label", "close the chat panel");
	} else {
		field.setAttribute("aria-label", "Type a message");
		field.addEventListener("keydown", event => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			take();
		});
		panel.append(field);
		button.setAttribute("aria-pressed", "true");
	}
	document.body.append(panel);
	window.post("Ann", "an earlier line");
});
