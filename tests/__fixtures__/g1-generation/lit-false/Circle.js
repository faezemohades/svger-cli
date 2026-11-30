import { LitElement, html, css, svg } from 'lit';

export class Circle extends LitElement {
  static properties = {
    className: { type: String },
    width: { type: String, reflect: true },
    height: { type: String, reflect: true },
    fill: { type: String, reflect: true },
    stroke: { type: String, reflect: true },
  };

  static styles = css`:host { display: inline-block; }`;

  constructor() {
    super();
    this.className = '';
    this.width = "24";
    this.height = "24";
    this.fill = "currentColor";
    this.stroke = '';
  }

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
        <circle cx="12" cy="12" r="9" fill="#3b82f6"/>
      </svg>
    `;
  }
}

customElements.define('circle', Circle);
