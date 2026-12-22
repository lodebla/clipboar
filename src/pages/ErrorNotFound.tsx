import { Button } from "../../src-bex/ui/controls";
import { navigate } from "../router";
import "./ErrorNotFound.css";

export default function ErrorNotFound() {
  return <main class="not-found"><div class="not-found-code">404</div><h1>Oops. Nothing here...</h1><Button variant="primary" onClick={() => navigate("/")}>Go Home</Button></main>;
}
