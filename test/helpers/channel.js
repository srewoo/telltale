// Stand-in for the other end of the private channel between the page-side
// interceptor and the content script.

/** Play the content script: collect what the interceptor sends. */
export function interceptorListener() {
  const seen = [];
  let channel = null;
  const onObs = (e) => seen.push(JSON.parse(e.detail));
  // Interceptors loaded by earlier tests also answer; the newest answers last.
  const onOffer = (e) => {
    if (channel) document.removeEventListener(channel, onObs);
    channel = e.detail;
    document.addEventListener(channel, onObs);
  };
  document.addEventListener("telltale:channel", onOffer);
  document.dispatchEvent(new CustomEvent("telltale:hello"));
  if (channel) document.dispatchEvent(new CustomEvent("telltale:accepted"));
  return { seen, get channel() { return channel; }, stop: () => {
    document.removeEventListener("telltale:channel", onOffer);
    if (channel) document.removeEventListener(channel, onObs);
  } };
}
