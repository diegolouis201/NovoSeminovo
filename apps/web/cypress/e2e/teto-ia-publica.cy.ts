// Teto diário de IA das páginas públicas (decisão do Diego, 29/11/2026:
// R$ 20/dia). O admin vê o gasto estimado de hoje e dos últimos 7 dias no
// painel da operação (/admin/operacao), junto do gasto dos agentes.

describe("Teto de IA das páginas públicas no painel da operação", () => {
  it("mostra o gasto de hoje, o teto e os 7 dias, sem rolagem lateral no celular", () => {
    cy.loginAs("admin@novoseminovo.com.br", "senha1234");
    cy.visit("/admin/operacao");
    cy.contains("IA das páginas públicas hoje (estimativa)").should("be.visible");
    cy.get("#ia-publica").within(() => {
      cy.contains("h3", "IA das páginas públicas").should("be.visible");
      cy.contains("Teto diário: R$ 20,00").should("exist");
      cy.contains("Últimos 7 dias").should("exist");
      cy.get("table caption").should("contain.text", "Gasto por dia (7 dias)");
      cy.get("tbody tr").should("have.length", 7);
      cy.get('[role="img"]').should("have.attr", "aria-label").and("match", /% do teto/);
    });
    cy.viewport(360, 740);
    cy.document().then((doc) => {
      expect(doc.documentElement.scrollWidth, "sem rolagem lateral").to.be.at.most(doc.documentElement.clientWidth);
    });
  });
});
