//! The dashboard Intelligence ships (`studio:` in its package, S8): it installs with the app, and each person's figures
//! are counted with their own rights (`FERRUM_INTELLIGENCE_DASHBOARD_TEST_DATABASE_URL`). Needs the platform with S8.

use ferrum_kernel::capability::Invocation;
use ferrum_kernel::{Error, ListQuery};
use ferrum_testkit::{Kit, app, database, run, uid};
use serde_json::{Map, Value, json};

#[test]
fn the_dashboard_installs_and_shows_each_person_their_own_figures() {
    run(async {
        let apps = [app!("metrics", ferrum_app_metrics), app!("studio", ferrum_studio), app!("intelligence", ferrum_app_intelligence)];
        let kit = Kit::boot(&database("FERRUM_INTELLIGENCE_DASHBOARD_TEST_DATABASE_URL"), &apps).await;
        // The install itself checks every shipped item: a bad one fails it, naming the item.
        let ws = kit.workspace("board", &["metrics", "studio", "intelligence"], json!({"timezone": "UTC"})).await;
        let (k, admin) = (kit.k.clone(), ws.admin.clone());
        let one = ws.user("one@board.test", &["Metric Reader", "Intelligence User"]).await;
        let two = ws.user("two@board.test", &["Metric Reader", "Intelligence User"]).await;
        let outsider = ws.user("out@board.test", &["Metric Reader"]).await;

        let ask = |who: &ferrum_kernel::Ctx, key: &str| {
            let (k, who) = (k.clone(), who.clone());
            let inv = Invocation::new("intelligence.question.create", json!({"values": {"question": "what is nothing we certified"}})).key(key.to_string());
            async move { k.invoke(&who, inv).await.unwrap() }
        };
        ask(&one, "board-1").await;
        ask(&one, "board-2").await;
        ask(&two, "board-3").await;

        let listed = ferrum_studio::builder::list(&k, &admin, "Dashboard", None, None, Some("intelligence")).await.unwrap();
        let board = listed["rows"].as_array().and_then(|a| a.iter().find(|d| d["label"] == "Intelligence")).cloned().expect("the shipped dashboard");
        assert_eq!(board["is_standard"], true, "{board}");
        let id = uid(&board);

        let read = |who: &ferrum_kernel::Ctx| {
            let (k, who) = (k.clone(), who.clone());
            async move { ferrum_studio::builder::dashboard_read(&k, &who, id, &Map::new(), true).await }
        };
        let figure = |board: &Value, i: &str| {
            board["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|it| it["i"] == i)
                .map(|it| it["widget"]["value"].as_str().map_or_else(|| it["widget"]["value"].to_string(), String::from))
        };
        let (a, b) = (read(&one).await.unwrap(), read(&two).await.unwrap());
        assert_eq!(
            (figure(&a, "asked"), figure(&b, "asked")),
            (Some("2".to_string()), Some("1".to_string())),
            "each is counted with their own rights: {a} {b}"
        );
        // Someone it is not shared with does not find it.
        assert!(matches!(read(&outsider).await, Err(Error::NotFound(_))));
        let _ = ListQuery::default();
    });
}
