/** An amount and its coin: where both are too long for the line, the coin's name is cut short, never the number. */
export const Amount = (props: { n: string; of: string }) => (
  <span class="om-amt" title={`${props.n} ${props.of}`}>
    <span>{props.n}</span>
    <span>{props.of}</span>
  </span>
);
