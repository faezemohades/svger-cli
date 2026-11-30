import { LitElement, html, css, svg } from 'lit';
import { customElement, property } from 'lit/decorators.js';

@customElement('fallback')
export class Fallback extends LitElement {
  @property({ type: String }) className = '';
  @property({ type: String, reflect: true }) width = "24";
  @property({ type: String, reflect: true }) height = "24";
  @property({ type: String, reflect: true }) fill = "currentColor";
  @property({ type: String, reflect: true }) stroke = '';

  static styles = css`:host { display: inline-block; }`;

  render() {
    return svg`
      <svg
        class="${this.className}"
        width="${this.width}"
        height="${this.height}"
        fill="${this.fill}"
        stroke="${this.stroke}"
        viewBox="0 0 24 24"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d="M0 0h24v24H0z"/>
      </svg>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fallback': Fallback;
  }
}
